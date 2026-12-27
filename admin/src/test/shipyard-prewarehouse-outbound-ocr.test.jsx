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
const OCR_PATH = `${BASE}/outbound-ocr-drafts`;

const DRAFT_A_ID = 'f1780001-1111-4111-8111-111111111111';
const DRAFT_B_ID = 'f1780002-2222-4222-8222-222222222222';
const DRAFT_W2_ID = 'f1780003-3333-4333-8333-333333333333';
const READY_ID = 'f1780004-4444-4444-8444-444444444444';
const EDIT_ID = 'f1780005-5555-4555-8555-555555555555';
const NOT_RUN_ID = 'f1780006-6666-4666-8666-666666666666';
const MANUAL_ID = 'f1780007-7777-4777-8777-777777777777';
const UNAVAILABLE_ID = 'f1780008-8888-4888-8888-888888888888';
const FAILED_ID = 'f1780009-9999-4999-8999-999999999999';
const ORDER_ID = 'e1780001-1111-4111-8111-111111111111';
const ROW_A_ID = 'a1780001-1111-4111-8111-111111111111';
const ROW_B_ID = 'a1780002-2222-4222-8222-222222222222';
const ROW_C_ID = 'a1780003-3333-4333-8333-333333333333';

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

function okBlob(blob) {
  return Promise.resolve({
    ok: true,
    status: 200,
    blob: () => Promise.resolve(blob),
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

function fileMeta(name = 'dispatch-original.jpg', sha = 'a') {
  return {
    file_name: name,
    content_type: 'image/jpeg',
    size: 1024,
    sha256: sha.repeat(64),
    uploaded_by: 'manager1',
    uploaded_at: '2026-12-27T10:00:00',
  };
}

function ocrRow(rowId, draftId, rowNo, overrides = {}) {
  return {
    row_id: rowId,
    draft_id: draftId,
    row_no: rowNo,
    ship_no: 'H-178',
    pallet_no: 'P-178',
    material_spec: '规格甲',
    requested_quantity: '2.0000',
    unit: '件',
    remark: null,
    ocr_suggestion: null,
    errors: [],
    created_order_line_id: null,
    ...overrides,
  };
}

function draftDetail(draftId, overrides = {}) {
  return {
    draft_id: draftId,
    warehouse_id: 1,
    status: 'DRAFT',
    ocr_status: 'NOT_RUN',
    source_document_no: 'DOC-OCR-178',
    source_date_raw: '2026-12-27',
    row_count: 0,
    error_count: 0,
    can_confirm: false,
    created_order_id: null,
    original_file: fileMeta(),
    ocr_file: null,
    has_ocr_file: false,
    uploaded_by: 'manager1',
    uploaded_at: '2026-12-27T10:00:00',
    updated_by: 'manager1',
    updated_at: '2026-12-27T10:05:00',
    reviewed_by: null,
    reviewed_at: null,
    confirmed_by: null,
    confirmed_at: null,
    rows: [],
    row_errors: [],
    draft_errors: [],
    errors: [],
    recognition_attempts: [],
    latest_attempt: null,
    ocr_error: null,
    ocr_tables: [],
    ocr_cells: [],
    ...overrides,
  };
}

function summaryOf(detail) {
  return { ...detail };
}

const DRAFT_A = draftDetail(DRAFT_A_ID, {
  source_document_no: 'DOC-OCR-A',
  rows: [ocrRow(ROW_A_ID, DRAFT_A_ID, 1)],
  row_count: 1,
});
const DRAFT_B = draftDetail(DRAFT_B_ID, {
  source_document_no: 'DOC-OCR-B',
  ocr_status: 'FAILED',
  has_ocr_file: true,
  ocr_file: fileMeta('dispatch-ocr-b.jpg', 'b'),
  ocr_error: {
    attempt_id: 'attempt-b',
    status: 'FAILED',
    code: 'OCR_PROVIDER_FAILED',
    message: 'B 草稿识别失败，可人工录入',
  },
  rows: [ocrRow(ROW_B_ID, DRAFT_B_ID, 1, { material_spec: '规格乙' })],
  row_count: 1,
});
const DRAFT_W2 = draftDetail(DRAFT_W2_ID, {
  warehouse_id: 2,
  source_document_no: 'DOC-OCR-W2',
  rows: [ocrRow(ROW_C_ID, DRAFT_W2_ID, 1, { ship_no: 'H-W2' })],
  row_count: 1,
});

const READY_ROW = ocrRow(ROW_A_ID, READY_ID, 1, {
  material_spec: '规格甲',
  requested_quantity: '5.0000',
  remark: '已对照原图',
  ocr_suggestion: {
    ship_no: 'H-178',
    pallet_no: 'P-178',
    material_spec: '规格甲',
    requested_quantity: '5',
    unit: '件',
    remark: '已对照原图',
  },
});
const READY_DETAIL = draftDetail(READY_ID, {
  source_document_no: 'DOC-OCR-READY',
  ocr_status: 'OCR_DONE',
  ocr_file: fileMeta('dispatch-ready-ocr.jpg', 'c'),
  has_ocr_file: true,
  rows: [READY_ROW],
  row_count: 1,
  can_confirm: true,
  reviewed_by: 'manager1',
  reviewed_at: '2026-12-27T10:10:00',
  ocr_tables: [
    {
      cells: [
        {
          row_start: 0,
          row_end: 1,
          col_start: 0,
          col_end: 3,
          text: '纸质派工单标题',
        },
        {
          row_start: 1,
          row_end: 2,
          col_start: 0,
          col_end: 1,
          text: '工程号',
        },
        {
          row_start: 1,
          row_end: 2,
          col_start: 1,
          col_end: 2,
          text: 'H-178',
        },
      ],
    },
  ],
});

const EDIT_ROW_ONE = ocrRow(ROW_A_ID, EDIT_ID, 1, {
  material_spec: '规格旧',
  requested_quantity: '2',
  remark: '原备注',
  ocr_suggestion: {
    ship_no: 'H-178',
    pallet_no: 'P-178',
    material_spec: '规格原值',
    requested_quantity: '2',
    unit: '件',
    remark: '原备注',
  },
  errors: [
    {
      row_no: 1,
      field: 'material_spec',
      code: 'OCR_FIELD_CONFLICT',
      message: '物资规格与识别原值冲突，请人工核对',
    },
  ],
});
const EDIT_ROW_TWO = ocrRow(ROW_B_ID, EDIT_ID, 2, {
  material_spec: '规格乙',
  requested_quantity: '3.5000',
  remark: null,
});
const EDIT_DETAIL = draftDetail(EDIT_ID, {
  source_document_no: 'DOC-OCR-EDIT',
  source_date_raw: '2026/12/27',
  ocr_status: 'OCR_DONE',
  ocr_file: fileMeta('dispatch-edit-ocr.jpg', 'd'),
  has_ocr_file: true,
  rows: [EDIT_ROW_ONE, EDIT_ROW_TWO],
  row_count: 2,
  error_count: 2,
  row_errors: EDIT_ROW_ONE.errors,
  draft_errors: [{ field: 'ocr', code: 'ROW_ERRORS', message: '请核对识别结果' }],
  errors: [EDIT_ROW_ONE.errors[0], { field: 'ocr', code: 'ROW_ERRORS', message: '请核对识别结果' }],
});

const NOT_RUN_DETAIL = draftDetail(NOT_RUN_ID, {
  source_document_no: 'DOC-OCR-NOT-RUN',
  ocr_file: fileMeta('dispatch-not-run-ocr.jpg', 'e'),
  has_ocr_file: true,
});

const MANUAL_DETAIL = draftDetail(MANUAL_ID, {
  source_document_no: 'DOC-OCR-MANUAL',
});

const UNAVAILABLE_DETAIL = draftDetail(UNAVAILABLE_ID, {
  source_document_no: 'DOC-OCR-UNAVAILABLE',
  ocr_status: 'UNAVAILABLE',
  ocr_file: fileMeta('dispatch-unavailable-ocr.jpg', 'f'),
  has_ocr_file: true,
  ocr_error: {
    attempt_id: 'attempt-unavailable',
    status: 'UNAVAILABLE',
    code: 'OCR_PROVIDER_NOT_CONFIGURED',
    message: '未配置云端 OCR，请人工录入',
  },
  latest_attempt: {
    attempt_id: 'attempt-unavailable',
    status: 'UNAVAILABLE',
    error_code: 'OCR_PROVIDER_NOT_CONFIGURED',
    error_message: '未配置云端 OCR，请人工录入',
  },
  recognition_attempts: [],
});

const recognizedRowOne = ocrRow(ROW_A_ID, NOT_RUN_ID, 1, {
  material_spec: '规格甲',
  requested_quantity: '2.0000',
  unit: '件',
  remark: '第一行',
  ocr_suggestion: {
    ship_no: 'H-178',
    pallet_no: 'P-178',
    material_spec: '规格甲',
    requested_quantity: '2',
    unit: '件',
    remark: '第一行',
  },
  errors: [
    {
      row_no: 1,
      field: 'ship_no',
      code: 'SHIP_NO_REVIEW',
      message: '请人工核对船号',
    },
  ],
});
const recognizedRowTwo = ocrRow(ROW_B_ID, NOT_RUN_ID, 2, {
  pallet_no: null,
  material_spec: '规格乙',
  requested_quantity: '3.5000',
  unit: '件',
  remark: null,
  ocr_suggestion: {
    ship_no: 'H-178',
    pallet_no: null,
    material_spec: '规格乙',
    requested_quantity: '3.5',
    unit: '件',
    remark: null,
  },
});
const RECOGNIZED_DETAIL = draftDetail(NOT_RUN_ID, {
  source_document_no: 'DOC-OCR-NOT-RUN',
  ocr_status: 'OCR_DONE',
  ocr_file: fileMeta('dispatch-not-run-ocr.jpg', 'e'),
  has_ocr_file: true,
  rows: [recognizedRowOne, recognizedRowTwo],
  row_count: 2,
  error_count: 1,
  row_errors: recognizedRowOne.errors,
  errors: recognizedRowOne.errors,
  ocr_tables: READY_DETAIL.ocr_tables,
  ocr_cells: [{ table_no: 1, row_start: 0, col_start: 0, text: '纸质派工单标题' }],
  recognition_attempts: [{ attempt_id: 'attempt-ok', status: 'OCR_DONE' }],
  latest_attempt: { attempt_id: 'attempt-ok', status: 'OCR_DONE' },
});

const FAILED_DETAIL = draftDetail(FAILED_ID, {
  source_document_no: 'DOC-OCR-FAILED',
  ocr_status: 'FAILED',
  ocr_file: fileMeta('dispatch-failed-ocr.jpg', '9'),
  has_ocr_file: true,
  rows: [ocrRow(ROW_A_ID, FAILED_ID, 1, { remark: '人工可改' })],
  row_count: 1,
  ocr_error: {
    attempt_id: 'attempt-failed',
    status: 'FAILED',
    code: 'OCR_PROVIDER_FAILED',
    message: '云端 OCR 暂不可用，可人工录入',
  },
  latest_attempt: {
    attempt_id: 'attempt-failed',
    status: 'FAILED',
    error_code: 'OCR_PROVIDER_FAILED',
    error_message: '云端 OCR 暂不可用，可人工录入',
  },
});

const CONFIRMED_DETAIL = {
  ...READY_DETAIL,
  status: 'CONFIRMED',
  can_confirm: false,
  created_order_id: ORDER_ID,
  confirmed_by: 'manager1',
  confirmed_at: '2026-12-27T15:00:00',
};

const ORDER_DETAIL = {
  order_id: ORDER_ID,
  warehouse_id: 1,
  source_document_no: 'DOC-OCR-READY',
  status: 'PENDING',
  requested_quantity_total: '5.0000',
  fulfilled_quantity_total: '0.0000',
  remaining_quantity_total: '5.0000',
  created_by: 'manager1',
  created_at: '2026-12-27T15:00:00',
  lines: [
    {
      line_id: 'c1780001-1111-4111-8111-111111111111',
      order_id: ORDER_ID,
      line_no: 1,
      ship_no: 'H-178',
      pallet_no: 'P-178',
      material_spec: '规格甲',
      requested_quantity: '5.0000',
      fulfilled_quantity: '0.0000',
      remaining_quantity: '5.0000',
      status: 'PENDING',
      confirmations: [],
      allocations: [],
    },
  ],
  confirmations: [],
  allocations: [],
  photos: [],
};

let server;
let getCalls;
let postCalls;
let putCalls;
let postFormCalls;
let originalCreateObjectURL;
let originalRevokeObjectURL;
let originalImage;
let originalGetContext;
let originalToBlob;
let objectUrlCounter;
let canvasState;
let imageState;

class FakeImage {
  constructor() {
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    this._src = '';
    imageState.instances.push(this);
  }

  get src() {
    return this._src;
  }

  set src(value) {
    this._src = value;
    if (imageState.fail) {
      this.onerror?.();
      return;
    }
    this.naturalWidth = imageState.width;
    this.naturalHeight = imageState.height;
    this.onload?.();
  }
}

function resetServer() {
  server = {
    drafts: [],
    details: {},
    blobs: {},
    orders: [],
    orderDetails: {},
    historyFailures: 0,
    historyHandler: null,
    detailHandler: null,
    detailGates: {},
    uploadHandler: null,
    saveHandler: null,
    recognizeHandler: null,
    confirmHandler: null,
  };
  getCalls = [];
  postCalls = [];
  putCalls = [];
  postFormCalls = [];
  api.get.mockReset();
  api.post.mockReset();
  api.put.mockReset();
  api.postForm.mockReset();
  api.patch.mockReset();
  api.delete.mockReset();
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
  api.post.mockImplementation((path, payload, options) => {
    postCalls.push({ path, payload, options });
    const pathname = urlParts(path).pathname;
    const recognize = new RegExp(
      `^${OCR_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)/recognize$`,
    ).exec(pathname);
    if (recognize && server.recognizeHandler) {
      return server.recognizeHandler(decodeURIComponent(recognize[1]), payload, options);
    }
    const confirm = new RegExp(
      `^${OCR_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)/confirm$`,
    ).exec(pathname);
    if (confirm && server.confirmHandler) {
      return server.confirmHandler(decodeURIComponent(confirm[1]), payload, options);
    }
    throw new Error(`Unexpected api.post call: ${path}`);
  });
  api.put.mockImplementation((path, payload, options) => {
    putCalls.push({ path, payload, options });
    const match = new RegExp(
      `^${OCR_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)$`,
    ).exec(urlParts(path).pathname);
    if (!match || !server.saveHandler) {
      throw new Error(`Unexpected api.put call: ${path}`);
    }
    return server.saveHandler(decodeURIComponent(match[1]), payload, options);
  });
  api.postForm.mockImplementation((path, formData, options) => {
    postFormCalls.push({ path, formData, options });
    if (path !== OCR_PATH || !server.uploadHandler) {
      throw new Error(`Unexpected api.postForm call: ${path}`);
    }
    return server.uploadHandler(formData, options);
  });
}

function handleGet(path, options = {}) {
  const url = urlParts(path);
  const { pathname } = url;
  if (pathname === ORDERS_PATH) {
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
  if (pathname.startsWith(`${ORDERS_PATH}/`)) {
    const orderId = decodeURIComponent(pathname.slice(ORDERS_PATH.length + 1));
    const detail = server.orderDetails[orderId];
    if (!detail) return errorJson({ error: 'prewarehouse_outbound_not_found' }, 404);
    return okJson(detail);
  }
  if (pathname === OCR_PATH) {
    if (server.historyHandler) {
      const custom = server.historyHandler(url, options);
      if (custom !== undefined && custom !== null) return custom;
    }
    if ((server.historyFailures || 0) > 0) {
      server.historyFailures -= 1;
      return errorJson({ message: 'temporary history failure' }, 503);
    }
    const warehouseId = Number(url.searchParams.get('warehouse_id') || 0);
    const status = url.searchParams.get('status') || '';
    const limit = Number(url.searchParams.get('limit') || '50');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = server.drafts
      .filter((draft) => Number(draft.warehouse_id) === warehouseId)
      .filter((draft) => !status || draft.status === status);
    return okJson({
      warehouse_id: warehouseId,
      drafts: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    });
  }
  if (pathname.startsWith(`${OCR_PATH}/`)) {
    const rest = pathname.slice(OCR_PATH.length + 1);
    const [encodedId, ...tail] = rest.split('/');
    const draftId = decodeURIComponent(encodedId);
    if (tail.length === 1 && (tail[0] === 'original' || tail[0] === 'ocr-file')) {
      const kind = tail[0] === 'original' ? 'original' : 'ocr';
      const blob = server.blobs[draftId]?.[kind];
      if (!blob) return errorJson({ message: 'image not found' }, 404);
      return okBlob(blob);
    }
    if (tail.length === 0) {
      if (server.detailHandler) {
        const custom = server.detailHandler(draftId, options);
        if (custom !== undefined && custom !== null) return custom;
      }
      if (server.detailGates[draftId]) return server.detailGates[draftId];
      if (server.details[draftId]) return okJson(server.details[draftId]);
      return errorJson({ message: 'draft not found' }, 404);
    }
  }
  throw new Error(`Unexpected api.get call: ${path}`);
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

function historyCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === OCR_PATH);
}

function detailCalls(draftId) {
  return getCalls.filter(
    ({ path }) => urlParts(path).pathname === `${OCR_PATH}/${draftId}`,
  );
}

function imageCalls(draftId, suffix) {
  return getCalls.filter(
    ({ path }) => urlParts(path).pathname === `${OCR_PATH}/${draftId}/${suffix}`,
  );
}

function orderDetailCalls(orderId) {
  return getCalls.filter(
    ({ path }) => urlParts(path).pathname === `${ORDERS_PATH}/${orderId}`,
  );
}

async function openWorkbench(expectedDocument) {
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-ocr-toggle'));
  const panel = screen.getByTestId('prewarehouse-outbound-ocr');
  if (expectedDocument) {
    await within(panel).findByText(expectedDocument);
  } else {
    await waitFor(() => expect(historyCalls().length).toBeGreaterThan(0));
  }
  return panel;
}

function historyRow(panel, documentNo) {
  const history = panel.querySelector('.prewarehouse-ocr-history');
  return within(history).getByText(documentNo).closest('tr');
}

async function openDraftFromHistory(panel, documentNo, draftId = '') {
  const row = historyRow(panel, documentNo);
  fireEvent.click(within(row).getByRole('button', { name: '查看草稿' }));
  if (draftId) {
    await waitFor(() => {
      expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
        .toHaveTextContent(draftId);
    });
  }
}

function selectOriginal(file) {
  fireEvent.change(screen.getByLabelText('选择原图（jpeg/png/webp，≤10 MB）'), {
    target: { files: [file] },
  });
}

function imageFile(name = 'dispatch-original.jpg', bytes = 'original-image-bytes') {
  return new File([bytes], name, { type: 'image/jpeg' });
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'SHIPYARD_MANAGER' };
  window.localStorage.clear();
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  originalImage = globalThis.Image;
  originalGetContext = HTMLCanvasElement.prototype.getContext;
  originalToBlob = HTMLCanvasElement.prototype.toBlob;
  objectUrlCounter = 0;
  URL.createObjectURL = vi.fn(() => {
    objectUrlCounter += 1;
    return `blob:ocr-test-${objectUrlCounter}`;
  });
  URL.revokeObjectURL = vi.fn();
  imageState = {
    width: 800,
    height: 600,
    fail: false,
    instances: [],
  };
  globalThis.Image = FakeImage;
  canvasState = {
    fail: false,
    lastBlob: null,
    mime: '',
    quality: 0,
    context: {
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: vi.fn(),
    },
    toBlob: vi.fn((callback, mime, quality) => {
      canvasState.mime = mime;
      canvasState.quality = quality;
      if (canvasState.fail) {
        callback(null);
        return;
      }
      const blob = new Blob(['sanitized-image-bytes'], { type: mime || 'image/jpeg' });
      canvasState.lastBlob = blob;
      callback(blob);
    }),
  };
  HTMLCanvasElement.prototype.getContext = vi.fn(() => canvasState.context);
  HTMLCanvasElement.prototype.toBlob = canvasState.toBlob;
  resetServer();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  globalThis.Image = originalImage;
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  HTMLCanvasElement.prototype.toBlob = originalToBlob;
});

async function openReadyConfirmDialog() {
  server.drafts = [summaryOf(READY_DETAIL)];
  server.details[READY_ID] = READY_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-READY');
  await openDraftFromHistory(panel, 'DOC-OCR-READY', READY_ID);
  const confirmButton = within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button');
  expect(confirmButton).toBeEnabled();
  fireEvent.click(confirmButton);
  const dialog = await screen.findByRole('dialog', { name: '确认 OCR 草稿' });
  return { panel, dialog };
}

test('F178 OCR 入口按角色/仓库显示：写角色可新建，VIEWER 等只读角色可看历史与草稿但不能操作', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    cleanup();
    resetServer();
    authState.user = { role };
    server.drafts = [summaryOf(DRAFT_A)];
    server.details[DRAFT_A_ID] = DRAFT_A;
    await renderPageAndWait();
    const panel = await openWorkbench('DOC-OCR-A');
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-new')).toBeEnabled();
    fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-new'));
    const dialog = await screen.findByRole('dialog', { name: '新建纸质派工单 OCR 草稿' });
    expect(within(dialog).getByLabelText('选择原图（jpeg/png/webp，≤10 MB）')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '新建纸质派工单 OCR 草稿' })).toBeNull();
    });
    expect(postFormCalls).toHaveLength(0);
    expect(postCalls).toHaveLength(0);
  }

  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    server.drafts = [summaryOf(UNAVAILABLE_DETAIL)];
    server.details[UNAVAILABLE_ID] = UNAVAILABLE_DETAIL;
    await renderPageAndWait();
    const panel = await openWorkbench('DOC-OCR-UNAVAILABLE');
    expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-new')).toBeNull();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-readonly'))
      .toHaveTextContent('当前角色可查看已有 OCR 草稿，但不能新建、上传、编辑、识别或确认。');
    await openDraftFromHistory(panel, 'DOC-OCR-UNAVAILABLE', UNAVAILABLE_ID);
    const detail = within(panel).getByTestId('prewarehouse-outbound-ocr-detail');
    expect(within(detail).queryByTestId('prewarehouse-outbound-ocr-save')).toBeNull();
    expect(within(detail).queryByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeNull();
    expect(within(detail).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
    expect(within(detail).queryByTestId('prewarehouse-outbound-ocr-add-row')).toBeNull();
    expect(detail.querySelectorAll('input')).toHaveLength(0);
    expect(detail).toHaveTextContent('未配置云端 OCR，请人工录入');
    expect(postCalls).toHaveLength(0);
    expect(postFormCalls).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
  }
});

test('F178 OCR 历史按 50 条分页、状态筛选回首页，刷新与失败重试不会自动写操作', async () => {
  server.drafts = Array.from({ length: 51 }, (_, index) => draftDetail(
    `history-ocr-${String(index).padStart(2, '0')}`,
    {
      source_document_no: `DOC-HIST-${String(index).padStart(2, '0')}`,
      status: index % 2 === 1 ? 'CONFIRMED' : 'DRAFT',
      can_confirm: index % 2 === 0,
      uploaded_at: `2026-12-27T10:${String(index).padStart(2, '0')}:00`,
    },
  ));
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-HIST-00');
  expect(within(panel).getAllByRole('button', { name: '查看草稿' })).toHaveLength(50);
  expect(within(panel).getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument();
  expect(historyCalls().at(-1).path).toContain('warehouse_id=1');
  expect(historyCalls().at(-1).path).toContain('limit=50');
  expect(historyCalls().at(-1).path).toContain('offset=0');

  fireEvent.click(within(panel).getByRole('button', { name: '下一页' }));
  await within(panel).findByText('DOC-HIST-50');
  await waitFor(() => {
    const params = urlParts(historyCalls().at(-1).path).searchParams;
    expect(params.get('offset')).toBe('50');
    expect(params.get('limit')).toBe('50');
  });
  expect(within(panel).queryByText('DOC-HIST-00')).toBeNull();

  fireEvent.change(within(panel).getByLabelText('按草稿状态筛选'), {
    target: { value: 'CONFIRMED' },
  });
  await within(panel).findByText('DOC-HIST-01');
  await waitFor(() => {
    expect(within(panel).queryByText('DOC-HIST-50')).toBeNull();
  });
  const params = urlParts(historyCalls().at(-1).path).searchParams;
  expect(params.get('status')).toBe('CONFIRMED');
  expect(params.get('offset')).toBe('0');
  expect(within(panel).getAllByRole('button', { name: '查看草稿' })).toHaveLength(25);
  expect(within(panel).getByText('第 1 / 1 页（共 25 条）')).toBeInTheDocument();
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
});

test('F178 OCR 历史加载失败可重试；空态、刷新与筛选正常', async () => {
  server.historyFailures = 1;
  await renderPageAndWait();
  fireEvent.click(screen.getByTestId('prewarehouse-outbound-ocr-toggle'));
  const panel = screen.getByTestId('prewarehouse-outbound-ocr');
  const alert = await within(panel).findByTestId('prewarehouse-outbound-ocr-history-error');
  expect(alert).toHaveTextContent('OCR 草稿加载失败 → 请点击「重试」再试。');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await within(panel).findByText('当前仓库暂无 OCR 草稿。');
  expect(historyCalls()).toHaveLength(2);

  server.drafts = [summaryOf(DRAFT_A)];
  server.details[DRAFT_A_ID] = DRAFT_A;
  fireEvent.click(within(panel).getByRole('button', { name: '刷新 OCR 草稿' }));
  await within(panel).findByText('DOC-OCR-A');
  fireEvent.change(within(panel).getByLabelText('按草稿状态筛选'), {
    target: { value: 'CONFIRMED' },
  });
  await within(panel).findByText('当前筛选下没有 OCR 草稿。');
  expect(within(panel).queryByText('DOC-OCR-A')).toBeNull();
  expect(historyCalls().at(-1).path).toContain('status=CONFIRMED');
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F178 同仓快速切 A/B：B 先返回、迟到 A 不覆盖，且旧请求被中止', async () => {
  server.drafts = [summaryOf(DRAFT_A), summaryOf(DRAFT_B)];
  server.details[DRAFT_A_ID] = DRAFT_A;
  server.details[DRAFT_B_ID] = DRAFT_B;
  const gateA = deferred();
  server.detailGates[DRAFT_A_ID] = gateA.promise;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-A');

  await openDraftFromHistory(panel, 'DOC-OCR-A');
  await waitFor(() => expect(detailCalls(DRAFT_A_ID)).toHaveLength(1));
  const signalA = detailCalls(DRAFT_A_ID)[0].options.signal;
  expect(signalA.aborted).toBe(false);

  await openDraftFromHistory(panel, 'DOC-OCR-B', DRAFT_B_ID);
  expect(signalA.aborted).toBe(true);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(DRAFT_B_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-detail'))
    .toHaveTextContent('B 草稿识别失败，可人工录入');
  expect(within(panel).getByLabelText('单号')).toHaveValue('DOC-OCR-B');

  await act(async () => {
    gateA.resolve(okJson(DRAFT_A));
    await gateA.promise;
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(DRAFT_B_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-detail'))
    .not.toHaveTextContent('DOC-OCR-A');
  expect(within(panel).getByLabelText('单号')).toHaveValue('DOC-OCR-B');
  expect(within(panel).getByLabelText('物资规格')).toHaveValue('规格乙');
  expect(detailCalls(DRAFT_A_ID)).toHaveLength(1);
  expect(detailCalls(DRAFT_B_ID)).toHaveLength(1);
});

test('F178 切仓清空 OCR 选择/详情并中止旧详情；新仓只读新仓历史', async () => {
  server.drafts = [summaryOf(DRAFT_A), summaryOf(DRAFT_W2)];
  server.details[DRAFT_A_ID] = DRAFT_A;
  server.details[DRAFT_W2_ID] = DRAFT_W2;
  const gateA = deferred();
  server.detailGates[DRAFT_A_ID] = gateA.promise;
  const view = await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-A');
  await openDraftFromHistory(panel, 'DOC-OCR-A');
  await waitFor(() => expect(detailCalls(DRAFT_A_ID)).toHaveLength(1));
  const signalA = detailCalls(DRAFT_A_ID)[0].options.signal;

  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  expect(screen.queryByTestId('prewarehouse-outbound-ocr')).toBeNull();
  expect(signalA.aborted).toBe(true);
  await act(async () => {
    gateA.resolve(okJson(DRAFT_A));
    await gateA.promise;
  });
  expect(screen.queryByTestId('prewarehouse-outbound-ocr')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-outbound-ocr-active-id')).toBeNull();

  const panelTwo = await openWorkbench('DOC-OCR-W2');
  expect(within(panelTwo).queryByText('DOC-OCR-A')).toBeNull();
  expect(within(panelTwo).queryByText('DOC-OCR-B')).toBeNull();
  await waitFor(() => {
    expect(urlParts(historyCalls().at(-1).path).searchParams.get('warehouse_id')).toBe('2');
  });
  await openDraftFromHistory(panelTwo, 'DOC-OCR-W2', DRAFT_W2_ID);
  expect(within(panelTwo).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(DRAFT_W2_ID);
  expect(detailCalls(DRAFT_A_ID)).toHaveLength(1);
});

test('F178 新建草稿：本地转正/裁切/遮盖生成新脱敏 Blob，原图与脱敏图分开 FormData，上传锁重且不自动识别/确认', async () => {
  const uploadedId = 'f1780010-1010-4010-8010-101010101010';
  const uploadedDetail = draftDetail(uploadedId, {
    source_document_no: null,
    source_date_raw: null,
    ocr_file: fileMeta('dispatch-original-ocr.jpg', '6'),
    has_ocr_file: true,
  });
  await renderPageAndWait();
  const panel = await openWorkbench();
  await within(panel).findByText('当前仓库暂无 OCR 草稿。');
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-new'));
  const dialog = await screen.findByRole('dialog', { name: '新建纸质派工单 OCR 草稿' });
  expect(api.postForm).not.toHaveBeenCalled();

  selectOriginal(new File(['not an image'], 'notes.txt', { type: 'text/plain' }));
  expect(await within(dialog).findByTestId('prewarehouse-outbound-ocr-editor-error'))
    .toHaveTextContent('仅支持 jpeg、png、webp 图片 → 请重新选择。');
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-selected-file'))
    .toHaveTextContent('尚未选择原图');
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();

  const file = imageFile();
  selectOriginal(file);
  await screen.findByTestId('prewarehouse-outbound-ocr-preview-canvas');
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-selected-file'))
    .toHaveTextContent(/已选原图：dispatch-original\.jpg（\d+ B）/);
  expect(URL.createObjectURL).toHaveBeenCalledWith(file);
  const originalUrl = within(dialog).getByTestId('prewarehouse-outbound-ocr-source-image')
    .getAttribute('src');
  expect(originalUrl).toBe('blob:ocr-test-1');
  expect(imageState.instances[0].src).toBe(originalUrl);
  expect(canvasState.toBlob).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-rotate'));
  expect(dialog).toHaveTextContent('当前旋转 90°');
  expect(within(dialog).getByLabelText('裁切宽度').value).toBe('600');
  expect(within(dialog).getByLabelText('裁切高度').value).toBe('800');

  fireEvent.change(within(dialog).getByLabelText('遮盖 X'), { target: { value: '5' } });
  fireEvent.change(within(dialog).getByLabelText('遮盖 Y'), { target: { value: '10' } });
  fireEvent.change(within(dialog).getByLabelText('遮盖宽度'), { target: { value: '100' } });
  fireEvent.change(within(dialog).getByLabelText('遮盖高度'), { target: { value: '40' } });
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-add-mask'));
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-mask-list'))
    .toHaveTextContent('已添加 1 个遮盖');
  const generate = within(dialog).getByTestId('prewarehouse-outbound-ocr-generate');
  expect(generate).toBeDisabled();
  fireEvent.click(generate);
  expect(canvasState.toBlob).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByRole('checkbox', {
    name: /我已人工确认：当前脱敏副本已转正、裁边/,
  }));
  expect(generate).toBeEnabled();
  fireEvent.click(generate);
  await screen.findByTestId('prewarehouse-outbound-ocr-sanitized-preview');
  expect(canvasState.toBlob).toHaveBeenCalledTimes(1);
  expect(canvasState.mime).toBe('image/jpeg');
  expect(canvasState.quality).toBe(0.9);
  const sanitizedBlob = canvasState.lastBlob;
  expect(sanitizedBlob).toBeInstanceOf(Blob);
  expect(sanitizedBlob).not.toBe(file);
  expect(URL.createObjectURL).toHaveBeenLastCalledWith(sanitizedBlob);
  const sanitizedUrl = within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-preview')
    .getAttribute('src');
  expect(sanitizedUrl).toBe('blob:ocr-test-2');
  expect(sanitizedUrl).not.toBe(originalUrl);
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-upload-notice'))
    .toHaveTextContent('脱敏副本已生成');
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-upload')).toBeEnabled();
  expect(api.postForm).not.toHaveBeenCalled();
  expect(api.post).not.toHaveBeenCalled();

  const uploadGate = deferred();
  server.uploadHandler = () => uploadGate.promise;
  const uploadButton = within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-upload');
  fireEvent.click(uploadButton);
  const busyButton = await within(dialog).findByRole('button', { name: '正在上传…' });
  expect(busyButton).toBeDisabled();
  expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled();
  fireEvent.click(busyButton);
  expect(postFormCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);

  const capturedForm = postFormCalls[0].formData;
  expect(postFormCalls[0].path).toBe(OCR_PATH);
  expect(capturedForm).toBeInstanceOf(FormData);
  expect([...capturedForm.keys()]).toEqual(['warehouse_id', 'original_file', 'ocr_file']);
  expect(capturedForm.get('warehouse_id')).toBe('1');
  const originalPart = capturedForm.get('original_file');
  const ocrPart = capturedForm.get('ocr_file');
  expect(originalPart.name).toBe(file.name);
  expect(originalPart.type).toBe('image/jpeg');
  expect(originalPart.size).toBe(file.size);
  expect(ocrPart).not.toBe(file);
  expect(ocrPart).not.toBe(originalPart);
  expect(ocrPart.name).toBe('dispatch-original-ocr.jpg');
  expect(ocrPart.type).toBe('image/jpeg');
  expect(ocrPart.size).toBe(sanitizedBlob.size);
  expect(ocrPart.size).not.toBe(originalPart.size);

  await act(async () => {
    server.drafts = [summaryOf(uploadedDetail)];
    uploadGate.resolve(okJson(uploadedDetail, 201));
    await uploadGate.promise;
  });
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
      .toHaveTextContent(uploadedId);
  });
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: '新建纸质派工单 OCR 草稿' })).toBeNull();
  });
  await waitFor(() => {
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(originalUrl);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(sanitizedUrl);
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveAttribute('data-ocr-status', 'NOT_RUN');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize')).toBeEnabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
    .toHaveTextContent('OCR 草稿已保存；尚未识别，更未生成出库单。');
  await waitFor(() => expect(historyCalls().length).toBeGreaterThanOrEqual(2));
  expect(postFormCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();
});

test('F178 上传失败保留原图选择与脱敏 Blob 可重试；成功后仍不自动识别或确认', async () => {
  const uploadedId = 'f1780011-1111-4111-8111-111111111111';
  const uploadedDetail = draftDetail(uploadedId, {
    source_document_no: 'DOC-OCR-RETRY',
    ocr_file: fileMeta('dispatch-original-ocr.jpg', '7'),
    has_ocr_file: true,
  });
  await renderPageAndWait();
  const panel = await openWorkbench();
  await within(panel).findByText('当前仓库暂无 OCR 草稿。');
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-new'));
  const dialog = await screen.findByRole('dialog', { name: '新建纸质派工单 OCR 草稿' });
  const file = imageFile('dispatch-retry.jpg');
  selectOriginal(file);
  await screen.findByTestId('prewarehouse-outbound-ocr-preview-canvas');
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /我已人工确认/ }));
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-generate'));
  await screen.findByTestId('prewarehouse-outbound-ocr-sanitized-preview');
  const sanitizedUrl = within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-preview')
    .getAttribute('src');
  const sanitizedSize = canvasState.lastBlob.size;

  server.uploadHandler = () => errorJson({ message: '图片存储暂不可用' }, 503);
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-upload'));
  const error = await within(dialog).findByTestId('prewarehouse-outbound-ocr-upload-error');
  expect(error).toHaveTextContent('图片存储暂不可用');
  expect(screen.getByRole('dialog', { name: '新建纸质派工单 OCR 草稿' })).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-selected-file'))
    .toHaveTextContent('dispatch-retry.jpg');
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-preview')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-upload')).toBeEnabled();
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-generate')).toHaveTextContent('重新生成脱敏副本');
  expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(sanitizedUrl);
  expect(postFormCalls).toHaveLength(1);

  server.uploadHandler = () => okJson(uploadedDetail, 201);
  server.drafts = [summaryOf(uploadedDetail)];
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-upload'));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
      .toHaveTextContent(uploadedId);
  });
  expect(postFormCalls).toHaveLength(2);
  expect(postFormCalls[1].formData.get('original_file').name).toBe('dispatch-retry.jpg');
  expect(postFormCalls[1].formData.get('ocr_file').size).toBe(sanitizedSize);
  expect(postCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-manual')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize')).toBeEnabled();
});

test('F178 本地生成失败保留原图和选择、不上传半成品；仅保存原图时不带 ocr_file且只能人工录入', async () => {
  await renderPageAndWait();
  const panel = await openWorkbench();
  await within(panel).findByText('当前仓库暂无 OCR 草稿。');
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-new'));
  const dialog = await screen.findByRole('dialog', { name: '新建纸质派工单 OCR 草稿' });
  const file = imageFile('dispatch-manual.jpg');
  selectOriginal(file);
  await screen.findByTestId('prewarehouse-outbound-ocr-preview-canvas');
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /我已人工确认/ }));
  canvasState.fail = true;
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-generate'));
  expect(await within(dialog).findByTestId('prewarehouse-outbound-ocr-editor-error'))
    .toHaveTextContent('脱敏副本生成失败 → 请检查图片和遮盖设置后重试；原图和选择仍保留。');
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-source-image')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-selected-file'))
    .toHaveTextContent('dispatch-manual.jpg');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-ocr-sanitized-preview')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-ocr-sanitized-upload')).toBeDisabled();
  expect(postFormCalls).toHaveLength(0);
  expect(screen.getByRole('dialog', { name: '新建纸质派工单 OCR 草稿' })).toBeInTheDocument();

  server.uploadHandler = () => okJson(MANUAL_DETAIL, 201);
  server.drafts = [summaryOf(MANUAL_DETAIL)];
  const originalOnly = within(dialog).getByTestId('prewarehouse-outbound-ocr-original-only-upload');
  expect(originalOnly).toBeEnabled();
  fireEvent.click(originalOnly);
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
      .toHaveTextContent(MANUAL_ID);
  });
  expect(postFormCalls).toHaveLength(1);
  const form = postFormCalls[0].formData;
  expect([...form.keys()]).toEqual(['warehouse_id', 'original_file']);
  expect(form.get('original_file').name).toBe('dispatch-manual.jpg');
  expect(form.get('original_file').size).toBe(file.size);
  expect(form.get('ocr_file')).toBeNull();
  expect(postCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-manual'))
    .toHaveTextContent('未保存脱敏副本，不能调用 OCR；可直接人工录入并保存。');
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
});

test('F178 原图/脱敏图预览仅在点击后走鉴权 Blob、Blob URL 及时 revoke，不写 localStorage', async () => {
  const originalBlob = new Blob(['stored-original'], { type: 'image/jpeg' });
  const ocrBlob = new Blob(['stored-sanitized'], { type: 'image/jpeg' });
  server.drafts = [summaryOf(READY_DETAIL)];
  server.details[READY_ID] = READY_DETAIL;
  server.blobs[READY_ID] = { original: originalBlob, ocr: ocrBlob };
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-READY');
  await openDraftFromHistory(panel, 'DOC-OCR-READY', READY_ID);
  expect(imageCalls(READY_ID, 'original')).toHaveLength(0);
  expect(imageCalls(READY_ID, 'ocr-file')).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-view-original'));
  const originalModal = await screen.findByTestId('prewarehouse-outbound-ocr-image-modal');
  const originalImg = await within(originalModal).findByTestId('prewarehouse-outbound-ocr-image');
  const originalDialog = screen.getByRole('dialog', { name: '草稿原图（仅留证）' });
  expect(originalModal).toHaveTextContent('原图只用于留证，不会作为 OCR 入参。');
  expect(originalDialog).toHaveTextContent('草稿原图（仅留证）');
  expect(originalImg).toHaveAttribute('src', 'blob:ocr-test-1');
  expect(originalImg.getAttribute('src')).not.toContain('/original');
  expect(URL.createObjectURL).toHaveBeenCalledWith(originalBlob);
  expect(imageCalls(READY_ID, 'original')).toHaveLength(1);
  expect(imageCalls(READY_ID, 'original')[0].options).toMatchObject({
    cache: 'no-store',
    silentPermissionDenied: true,
  });
  expect(imageCalls(READY_ID, 'original')[0].options.signal).toBeDefined();
  fireEvent.click(originalDialog.querySelector('.modal-close'));
  await waitFor(() => {
    expect(screen.queryByTestId('prewarehouse-outbound-ocr-image-modal')).toBeNull();
  });
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ocr-test-1');

  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-view-ocr'));
  const ocrModal = await screen.findByTestId('prewarehouse-outbound-ocr-image-modal');
  const ocrImg = await within(ocrModal).findByTestId('prewarehouse-outbound-ocr-image');
  const ocrDialog = screen.getByRole('dialog', { name: '脱敏副本（用于 OCR）' });
  expect(ocrModal).toHaveTextContent('这是本地处理的脱敏副本；识别请求只使用此图。');
  expect(ocrImg).toHaveAttribute('src', 'blob:ocr-test-2');
  expect(URL.createObjectURL).toHaveBeenCalledWith(ocrBlob);
  expect(imageCalls(READY_ID, 'ocr-file')).toHaveLength(1);
  expect(imageCalls(READY_ID, 'ocr-file')[0].options).toMatchObject({
    cache: 'no-store',
    silentPermissionDenied: true,
  });
  fireEvent.click(ocrDialog.querySelector('.modal-close'));
  await waitFor(() => {
    expect(screen.queryByTestId('prewarehouse-outbound-ocr-image-modal')).toBeNull();
  });
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ocr-test-2');
  expect(window.localStorage.length).toBe(0);
  expect(postCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F178 NOT_RUN 含脱敏图仅点击识别一次：锁重、成功后 OCR_DONE 不再重调，并展示 OCR 原值/只读原表/行错误', async () => {
  server.drafts = [summaryOf(NOT_RUN_DETAIL)];
  server.details[NOT_RUN_ID] = NOT_RUN_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-NOT-RUN');
  await openDraftFromHistory(panel, 'DOC-OCR-NOT-RUN', NOT_RUN_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveAttribute('data-ocr-status', 'NOT_RUN');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveTextContent('脱敏副本已保存，尚未识别。');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'))
    .toHaveTextContent('识别脱敏图');
  expect(postCalls).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
  expect(imageCalls(NOT_RUN_ID, 'ocr-file')).toHaveLength(0);

  const recognizeGate = deferred();
  server.recognizeHandler = () => recognizeGate.promise;
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'));
  await waitFor(() => expect(postCalls).toHaveLength(1));
  const busyButton = within(panel).getByTestId('prewarehouse-outbound-ocr-recognize');
  expect(busyButton).toHaveTextContent('正在识别…');
  expect(busyButton).toBeDisabled();
  fireEvent.click(busyButton);
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${NOT_RUN_ID}/recognize`);
  expect(postCalls[0].payload).toBeNull();
  expect(postCalls[0].options.signal).toBeDefined();
  expect(putCalls).toHaveLength(0);
  expect(api.postForm).not.toHaveBeenCalled();

  await act(async () => {
    server.details[NOT_RUN_ID] = RECOGNIZED_DETAIL;
    server.drafts = [summaryOf(RECOGNIZED_DETAIL)];
    recognizeGate.resolve(okJson(RECOGNIZED_DETAIL));
    await recognizeGate.promise;
  });
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
      .toHaveAttribute('data-ocr-status', 'OCR_DONE');
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-status-badge'))
    .toHaveTextContent('已识别，需逐行校对');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveTextContent('已识别，需逐行校对；OCR 原值仅供对照，不会直接成为订单。');
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  expect(within(panel).getAllByTestId('prewarehouse-outbound-ocr-row')).toHaveLength(2);
  const suggestions = within(panel).getAllByTestId('prewarehouse-outbound-ocr-suggestion');
  expect(suggestions).toHaveLength(2);
  expect(suggestions[0]).toHaveTextContent('OCR 原值');
  expect(suggestions[0]).toHaveTextContent('船号：H-178');
  expect(suggestions[0]).toHaveTextContent('物资规格：规格甲');
  expect(suggestions[0]).toHaveTextContent('数量：2');
  const rowErrors = within(panel).getAllByTestId('prewarehouse-outbound-ocr-row-errors');
  expect(rowErrors).toHaveLength(1);
  expect(rowErrors[0]).toHaveTextContent('请人工核对船号');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();
  const raw = within(panel).getByTestId('prewarehouse-outbound-ocr-raw');
  expect(raw).toHaveTextContent('原始 OCR 表格（只读）');
  expect(raw).toHaveTextContent('原始识别表格仅供核对，不可直接当订单。');
  expect(raw).toHaveTextContent('纸质派工单标题');
  expect(raw).toHaveTextContent('工程号');
  expect(raw).toHaveTextContent('H-178');
  expect(raw.querySelectorAll('input,textarea,select')).toHaveLength(0);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
    .toHaveTextContent('识别完成，请逐行校对');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
  expect(postCalls).toHaveLength(1);
  expect(putCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F178 UNAVAILABLE 展示后端原因并人工可改；用户点重试仍失败后保留草稿/原因且不自动重调', async () => {
  const failedSame = {
    ...FAILED_DETAIL,
    draft_id: UNAVAILABLE_ID,
    source_document_no: UNAVAILABLE_DETAIL.source_document_no,
    original_file: UNAVAILABLE_DETAIL.original_file,
    ocr_file: UNAVAILABLE_DETAIL.ocr_file,
    uploaded_at: UNAVAILABLE_DETAIL.uploaded_at,
  };
  server.drafts = [summaryOf(UNAVAILABLE_DETAIL)];
  server.details[UNAVAILABLE_ID] = UNAVAILABLE_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-UNAVAILABLE');
  await openDraftFromHistory(panel, 'DOC-OCR-UNAVAILABLE', UNAVAILABLE_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveAttribute('data-ocr-status', 'UNAVAILABLE');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveTextContent('OCR 暂时不可用；原图留证、草稿校对和人工录入仍可使用');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize-error'))
    .toHaveTextContent('未配置云端 OCR，请人工录入');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'))
    .toHaveTextContent('重试识别');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
  expect(postCalls).toHaveLength(0);

  server.recognizeHandler = () => {
    server.details[UNAVAILABLE_ID] = failedSame;
    server.drafts = [summaryOf(failedSame)];
    return errorJson({ message: '云端 OCR 暂不可用，可人工录入' }, 503);
  };
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
      .toHaveAttribute('data-ocr-status', 'FAILED');
  });
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${UNAVAILABLE_ID}/recognize`);
  expect(postCalls[0].payload).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize-error'))
    .toHaveTextContent('云端 OCR 暂不可用，可人工录入');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-state'))
    .toHaveTextContent('本次识别失败；原图留证、草稿校对和人工录入仍可使用');
  const retry = within(panel).getByTestId('prewarehouse-outbound-ocr-recognize');
  expect(retry).toHaveTextContent('重试识别');
  expect(retry).toBeEnabled();
  const row = within(panel).getByTestId('prewarehouse-outbound-ocr-row');
  const remark = within(row).getByLabelText('备注');
  expect(remark).toBeEnabled();
  expect(remark).toHaveValue('人工可改');
  fireEvent.change(remark, { target: { value: '人工录入保持可用' } });
  expect(remark).toHaveValue('人工录入保持可用');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-dirty')).toBeInTheDocument();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
  expect(retry).toBeDisabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize-error'))
    .toHaveTextContent('云端 OCR 暂不可用，可人工录入');
  expect(postCalls).toHaveLength(1);
});

test('F178 校对可改头/行、增删行、保留原错行和 OCR 原值；PUT 全量提交，保存后以后端零错误结果开放确认', async () => {
  server.drafts = [summaryOf(EDIT_DETAIL)];
  server.details[EDIT_ID] = EDIT_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-EDIT');
  await openDraftFromHistory(panel, 'DOC-OCR-EDIT', EDIT_ID);
  let rows = within(panel).getAllByTestId('prewarehouse-outbound-ocr-row');
  expect(rows).toHaveLength(2);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-draft-errors'))
    .toHaveTextContent('请核对识别结果');
  expect(within(rows[0]).getByTestId('prewarehouse-outbound-ocr-row-errors'))
    .toHaveTextContent('物资规格与识别原值冲突，请人工核对');
  expect(within(rows[0]).getByTestId('prewarehouse-outbound-ocr-suggestion'))
    .toHaveTextContent('OCR 原值');
  expect(within(rows[0]).getByLabelText('物资规格')).toHaveValue('规格旧');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();

  fireEvent.change(within(panel).getByLabelText('单号'), {
    target: { value: '  DOC-EDIT  ' },
  });
  fireEvent.change(within(panel).getByLabelText('日期原值'), {
    target: { value: '' },
  });
  fireEvent.change(within(rows[0]).getByLabelText('物资规格'), {
    target: { value: '规格甲' },
  });
  fireEvent.change(within(rows[0]).getByLabelText('数量'), {
    target: { value: '2.5000' },
  });
  expect(within(rows[0]).getByLabelText('物资规格')).toHaveValue('规格甲');
  expect(within(rows[0]).getByTestId('prewarehouse-outbound-ocr-suggestion'))
    .toHaveTextContent('规格原值');
  expect(within(rows[0]).getByTestId('prewarehouse-outbound-ocr-row-errors'))
    .toHaveTextContent('物资规格与识别原值冲突，请人工核对');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-dirty')).toBeInTheDocument();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();

  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-add-row'));
  rows = within(panel).getAllByTestId('prewarehouse-outbound-ocr-row');
  expect(rows).toHaveLength(3);
  expect(within(rows[0]).getByLabelText('物资规格')).toHaveValue('规格甲');
  expect(within(rows[1]).getByLabelText('物资规格')).toHaveValue('规格乙');
  expect(within(rows[2]).getByLabelText('船号')).toHaveValue('');
  fireEvent.change(within(rows[2]).getByLabelText('船号'), {
    target: { value: 'H-NEW' },
  });
  fireEvent.change(within(rows[2]).getByLabelText('托盘号'), {
    target: { value: 'P-NEW' },
  });
  fireEvent.change(within(rows[2]).getByLabelText('物资规格'), {
    target: { value: '规格丙' },
  });
  fireEvent.change(within(rows[2]).getByLabelText('数量'), {
    target: { value: '1.0000' },
  });
  fireEvent.change(within(rows[2]).getByLabelText('单位'), {
    target: { value: '箱' },
  });
  fireEvent.change(within(rows[2]).getByLabelText('备注'), {
    target: { value: '手工补录' },
  });
  expect(within(rows[0]).getByLabelText('船号')).toHaveValue('H-178');
  expect(within(rows[0]).getByLabelText('物资规格')).toHaveValue('规格甲');

  fireEvent.click(within(rows[1]).getByRole('button', { name: '移除第 2 行' }));
  rows = within(panel).getAllByTestId('prewarehouse-outbound-ocr-row');
  expect(rows).toHaveLength(2);
  expect(within(rows[0]).getByTestId('prewarehouse-outbound-ocr-row-errors'))
    .toHaveTextContent('物资规格与识别原值冲突，请人工核对');
  expect(within(rows[1]).getByLabelText('船号')).toHaveValue('H-NEW');
  expect(within(rows[1]).getByLabelText('物资规格')).toHaveValue('规格丙');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button'));
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();

  const saveGate = deferred();
  server.saveHandler = () => saveGate.promise;
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-save'));
  await waitFor(() => expect(putCalls).toHaveLength(1));
  const saveButton = within(panel).getByTestId('prewarehouse-outbound-ocr-save');
  expect(saveButton).toBeDisabled();
  expect(saveButton).toHaveTextContent('正在保存…');
  fireEvent.click(saveButton);
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0].path).toBe(`${OCR_PATH}/${EDIT_ID}`);
  expect(putCalls[0].options.signal).toBeDefined();
  expect(putCalls[0].payload).toEqual({
    source_document_no: 'DOC-EDIT',
    source_date_raw: null,
    rows: [
      {
        ship_no: 'H-178',
        pallet_no: 'P-178',
        material_spec: '规格甲',
        requested_quantity: '2.5000',
        unit: '件',
        remark: '原备注',
      },
      {
        ship_no: 'H-NEW',
        pallet_no: 'P-NEW',
        material_spec: '规格丙',
        requested_quantity: '1.0000',
        unit: '箱',
        remark: '手工补录',
      },
    ],
  });
  expect(Object.keys(putCalls[0].payload).sort()).toEqual([
    'rows',
    'source_date_raw',
    'source_document_no',
  ]);
  for (const row of putCalls[0].payload.rows) {
    expect(Object.keys(row).sort()).toEqual([
      'material_spec',
      'pallet_no',
      'remark',
      'requested_quantity',
      'ship_no',
      'unit',
    ]);
  }

  const savedEdit = draftDetail(EDIT_ID, {
    source_document_no: 'DOC-EDIT',
    source_date_raw: null,
    ocr_status: 'OCR_DONE',
    ocr_file: fileMeta('dispatch-edit-ocr.jpg', 'd'),
    has_ocr_file: true,
    rows: [
      ocrRow('a1780011-1111-4111-8111-111111111111', EDIT_ID, 1, {
        material_spec: '规格甲',
        requested_quantity: '2.5000',
        remark: '原备注',
        ocr_suggestion: EDIT_ROW_ONE.ocr_suggestion,
      }),
      ocrRow('a1780012-2222-4222-8222-222222222222', EDIT_ID, 2, {
        ship_no: 'H-NEW',
        pallet_no: 'P-NEW',
        material_spec: '规格丙',
        requested_quantity: '1.0000',
        unit: '箱',
        remark: '手工补录',
      }),
    ],
    row_count: 2,
    error_count: 0,
    can_confirm: true,
    reviewed_by: 'manager1',
    reviewed_at: '2026-12-27T12:00:00',
  });
  await act(async () => {
    server.details[EDIT_ID] = savedEdit;
    server.drafts = [summaryOf(savedEdit)];
    saveGate.resolve(okJson(savedEdit));
    await saveGate.promise;
  });
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
      .toHaveTextContent('草稿已保存；错误数与能否确认以后端返回为准。');
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(EDIT_ID);
  rows = within(panel).getAllByTestId('prewarehouse-outbound-ocr-row');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveAttribute('data-row-no', '1');
  expect(rows[1]).toHaveAttribute('data-row-no', '2');
  expect(within(rows[0]).getByLabelText('物资规格')).toHaveValue('规格甲');
  expect(within(rows[0]).getByLabelText('数量')).toHaveValue('2.5000');
  expect(within(rows[1]).getByLabelText('船号')).toHaveValue('H-NEW');
  expect(within(panel).getByLabelText('单号')).toHaveValue('DOC-EDIT');
  expect(within(panel).getByLabelText('日期原值')).toHaveValue('');
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-dirty')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-draft-errors')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-row-errors')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeEnabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
  expect(putCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
});

test('F178 未保存修改不能确认；保存 422 保留当前编辑/错误并标记字段，同批重试成功后才允许确认', async () => {
  server.drafts = [summaryOf(READY_DETAIL)];
  server.details[READY_ID] = READY_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-READY');
  await openDraftFromHistory(panel, 'DOC-OCR-READY', READY_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeEnabled();
  const row = within(panel).getByTestId('prewarehouse-outbound-ocr-row');
  const remark = within(row).getByLabelText('备注');
  fireEvent.change(remark, { target: { value: '人工备注-未保存' } });
  expect(remark).toHaveValue('人工备注-未保存');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-dirty'))
    .toHaveTextContent('有未保存的修改，保存前不能确认。');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button'));
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();
  expect(postCalls).toHaveLength(0);

  server.saveHandler = () => errorJson({
    message: '草稿数量无效，请核对后重试',
    field: 'rows[0].requested_quantity',
  }, 422);
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-save'));
  const saveError = await within(panel).findByTestId('prewarehouse-outbound-ocr-save-error');
  expect(saveError).toHaveTextContent('草稿数量无效，请核对后重试');
  expect(saveError).toHaveTextContent('字段：rows[0].requested_quantity');
  expect(within(panel).getByLabelText('备注')).toHaveValue('人工备注-未保存');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-dirty')).toBeInTheDocument();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(READY_ID);
  expect(putCalls).toHaveLength(1);
  expect(putCalls[0].payload.source_document_no).toBe('DOC-OCR-READY');
  expect(putCalls[0].payload.source_date_raw).toBe('2026-12-27');
  expect(putCalls[0].payload.rows[0].remark).toBe('人工备注-未保存');
  expect(putCalls[0].payload.rows[0].ocr_suggestion).toBeUndefined();
  expect(putCalls[0].payload.rows[0].errors).toBeUndefined();
  expect(putCalls[0].payload.rows[0].row_no).toBeUndefined();
  expect(postCalls).toHaveLength(0);

  const savedReady = {
    ...READY_DETAIL,
    rows: [{ ...READY_ROW, remark: '人工备注-未保存' }],
    can_confirm: true,
    reviewed_at: '2026-12-27T12:30:00',
  };
  server.saveHandler = () => okJson(savedReady);
  server.details[READY_ID] = savedReady;
  server.drafts = [summaryOf(savedReady)];
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-save'));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
      .toHaveTextContent('草稿已保存');
  });
  expect(putCalls).toHaveLength(2);
  expect(putCalls[1].payload.rows[0].remark).toBe('人工备注-未保存');
  expect(within(panel).getByLabelText('备注')).toHaveValue('人工备注-未保存');
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-save-error')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-dirty')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeEnabled();
  expect(postCalls).toHaveLength(0);
});

test('F178 已保存 can_confirm 草稿确认弹窗信息齐全；201 只 POST B177 confirm，锁重并更新只读草稿/刷新列表/打开 PENDING 出库单', async () => {
  const { panel, dialog } = await openReadyConfirmDialog();
  expect(dialog).toHaveTextContent('DOC-OCR-READY');
  expect(dialog).toHaveTextContent('待出库单（PENDING）');
  expect(dialog).toHaveTextContent('确认后将按当前已保存、零错误的草稿生成一张待出库单（PENDING），不会直接扣库存。');
  const labels = ['单号', '将生成出库行数', '将生成'];
  for (const label of labels) {
    expect(within(dialog).getByText(label).parentElement).toHaveTextContent(label);
  }
  expect(within(dialog).getByText('将生成出库行数').parentElement).toHaveTextContent('1');
  expect(postCalls).toHaveLength(0);
  expect(orderDetailCalls(ORDER_ID)).toHaveLength(0);

  const confirmGate = deferred();
  server.confirmHandler = () => confirmGate.promise;
  const submit = within(dialog).getByTestId('prewarehouse-outbound-ocr-confirm-submit');
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(submit).toBeDisabled();
  expect(submit).toHaveTextContent('正在确认…');
  fireEvent.click(submit);
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${READY_ID}/confirm`);
  expect(postCalls[0].payload).toBeNull();
  expect(postCalls[0].options.signal).toBeDefined();
  expect(putCalls).toHaveLength(0);
  expect(api.postForm).not.toHaveBeenCalled();
  const historyBefore = historyCalls().length;
  expect(orderDetailCalls(ORDER_ID)).toHaveLength(0);

  server.details[READY_ID] = CONFIRMED_DETAIL;
  server.drafts = [summaryOf(CONFIRMED_DETAIL)];
  server.orderDetails[ORDER_ID] = ORDER_DETAIL;
  server.orders = [ORDER_DETAIL];
  await act(async () => {
    confirmGate.resolve(okJson({
      draft: CONFIRMED_DETAIL,
      order: { ...ORDER_DETAIL },
    }, 201));
    await confirmGate.promise;
  });
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-readonly-detail'))
      .toHaveTextContent('已确认的草稿只读，不能编辑、识别或再次确认。');
  });
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(READY_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
    .toHaveTextContent(`OCR 草稿已确认，已生成待出库单 ${ORDER_ID}。`);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-open-order'))
    .toHaveTextContent('查看出库单');
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-save')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-add-row')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-detail').querySelectorAll('input'))
    .toHaveLength(0);
  await waitFor(() => expect(historyCalls().length).toBeGreaterThan(historyBefore));
  await waitFor(() => expect(orderDetailCalls(ORDER_ID)).toHaveLength(1));
  const orderDetail = await screen.findByTestId('prewarehouse-outbound-detail');
  expect(orderDetail).toHaveTextContent(ORDER_ID);
  expect(orderDetail).toHaveTextContent('待出库');
  const orderLines = within(orderDetail).getAllByTestId('prewarehouse-outbound-line');
  expect(orderLines).toHaveLength(1);
  expect(orderLines[0]).toHaveTextContent('H-178');
  expect(orderLines[0]).toHaveTextContent('待出库');
  expect(postCalls).toHaveLength(1);
  expect(api.post.mock.calls).toHaveLength(1);
  expect(putCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();
});

test('F178 确认重复返回 200 仍按成功更新 CONFIRMED、显示既有单提示并打开同一 created_order_id', async () => {
  const { panel, dialog } = await openReadyConfirmDialog();
  server.details[READY_ID] = CONFIRMED_DETAIL;
  server.drafts = [summaryOf(CONFIRMED_DETAIL)];
  server.orderDetails[ORDER_ID] = ORDER_DETAIL;
  server.orders = [ORDER_DETAIL];
  server.confirmHandler = () => okJson({
    draft: CONFIRMED_DETAIL,
    order: { order_id: ORDER_ID, status: 'PENDING' },
  }, 200);
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-confirm-submit'));
  await waitFor(() => expect(orderDetailCalls(ORDER_ID)).toHaveLength(1));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-readonly-detail'))
      .toBeInTheDocument();
  });
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
    .toHaveTextContent(`该 OCR 草稿此前已确认，已打开对应待出库单 ${ORDER_ID}。`);
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();
  expect(screen.getByTestId('prewarehouse-outbound-detail')).toHaveTextContent(ORDER_ID);
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${READY_ID}/confirm`);
  expect(postCalls[0].payload).toBeNull();
  expect(putCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('F178 历史列展示状态/OCR状态/单号/行错误数/人时/生成订单号，已确认订单号可打开既有出库单', async () => {
  server.drafts = [summaryOf(CONFIRMED_DETAIL)];
  server.details[READY_ID] = CONFIRMED_DETAIL;
  server.orderDetails[ORDER_ID] = ORDER_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-READY');
  const row = historyRow(panel, 'DOC-OCR-READY');
  expect(row).toHaveTextContent('已确认');
  expect(row).toHaveTextContent('已识别，需逐行校对');
  expect(row).toHaveTextContent(READY_ID);
  expect(row).toHaveTextContent('1 行 / 0 个错误');
  expect(row).toHaveTextContent('manager1');
  expect(row).toHaveTextContent('2026-12-27');
  expect(row).toHaveTextContent(ORDER_ID);
  fireEvent.click(within(row).getByRole('button', { name: '查看出库单' }));
  await waitFor(() => expect(orderDetailCalls(ORDER_ID)).toHaveLength(1));
  const orderDetail = await screen.findByTestId('prewarehouse-outbound-detail');
  expect(orderDetail).toHaveTextContent(ORDER_ID);
  expect(orderDetail).toHaveTextContent('DOC-OCR-READY');
  expect(orderDetail).toHaveTextContent('待出库');
  expect(within(orderDetail).getAllByTestId('prewarehouse-outbound-line')).toHaveLength(1);
  expect(postCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
  expect(putCalls).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();

  await openDraftFromHistory(panel, 'DOC-OCR-READY', READY_ID);
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-readonly-detail'))
    .toBeInTheDocument();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-save')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-open-order')).toBeEnabled();
});

test('F178 确认 409/422 保留当前草稿与错误、可重试，不打开订单且不改走手工建单', async () => {
  for (const status of [409, 422]) {
    cleanup();
    resetServer();
    const { panel, dialog } = await openReadyConfirmDialog();
    const message = status === 409
      ? 'OCR 草稿状态已变化，请刷新后重试'
      : '草稿当前仍有错误，不能确认';
    server.confirmHandler = () => errorJson({ message, field: 'can_confirm' }, status);
    const submit = within(dialog).getByTestId('prewarehouse-outbound-ocr-confirm-submit');
    fireEvent.click(submit);
    const error = await within(dialog).findByTestId('prewarehouse-outbound-ocr-confirm-error');
    expect(error).toHaveTextContent(message);
    expect(error).toHaveTextContent('当前草稿和错误仍保留。');
    expect(screen.getByRole('dialog', { name: '确认 OCR 草稿' })).toBeInTheDocument();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
      .toHaveTextContent(READY_ID);
    expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-readonly-detail')).toBeNull();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeEnabled();
    expect(orderDetailCalls(ORDER_ID)).toHaveLength(0);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].path).toBe(`${OCR_PATH}/${READY_ID}/confirm`);
    expect(postCalls[0].payload).toBeNull();
    await waitFor(() => expect(submit).toBeEnabled());
    expect(submit).toHaveTextContent('确认生成');
    expect(putCalls).toHaveLength(0);
    expect(postFormCalls).toHaveLength(0);
    expect(api.post).toHaveBeenCalledTimes(1);
  }
});

test('F178 确认网络异常保留草稿/错误；对同一草稿重试成功只走 B177 confirm 并打开同一订单', async () => {
  const { panel, dialog } = await openReadyConfirmDialog();
  server.confirmHandler = () => Promise.reject(new Error('network offline'));
  const submit = within(dialog).getByTestId('prewarehouse-outbound-ocr-confirm-submit');
  fireEvent.click(submit);
  const error = await within(dialog).findByTestId('prewarehouse-outbound-ocr-confirm-error');
  expect(error).toHaveTextContent(
    '网络异常，无法确定确认结果 → 请重试同一草稿确认；不会改用手工建单。',
  );
  expect(error).toHaveTextContent('当前草稿和错误仍保留。');
  expect(screen.getByRole('dialog', { name: '确认 OCR 草稿' })).toBeInTheDocument();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-active-id'))
    .toHaveTextContent(READY_ID);
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-readonly-detail')).toBeNull();
  expect(orderDetailCalls(ORDER_ID)).toHaveLength(0);
  expect(postCalls).toHaveLength(1);
  await waitFor(() => expect(submit).toBeEnabled());
  expect(submit).toHaveTextContent('确认生成');

  server.details[READY_ID] = CONFIRMED_DETAIL;
  server.drafts = [summaryOf(CONFIRMED_DETAIL)];
  server.orderDetails[ORDER_ID] = ORDER_DETAIL;
  server.orders = [ORDER_DETAIL];
  server.confirmHandler = () => okJson({
    draft: CONFIRMED_DETAIL,
    order: { order_id: ORDER_ID, status: 'PENDING' },
  }, 201);
  fireEvent.click(submit);
  await waitFor(() => expect(orderDetailCalls(ORDER_ID)).toHaveLength(1));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-readonly-detail'))
      .toBeInTheDocument();
  });
  expect(screen.queryByRole('dialog', { name: '确认 OCR 草稿' })).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
    .toHaveTextContent(`OCR 草稿已确认，已生成待出库单 ${ORDER_ID}。`);
  expect(screen.getByTestId('prewarehouse-outbound-detail')).toHaveTextContent(ORDER_ID);
  expect(postCalls).toHaveLength(2);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${READY_ID}/confirm`);
  expect(postCalls[1].path).toBe(`${OCR_PATH}/${READY_ID}/confirm`);
  expect(postCalls[0].payload).toBeNull();
  expect(postCalls[1].payload).toBeNull();
  expect(putCalls).toHaveLength(0);
  expect(postFormCalls).toHaveLength(0);
  expect(api.post).toHaveBeenCalledTimes(2);
});

const F181_REVIEW_LOCK_HINT = '已保存人工校对，不能再重跑 OCR 覆盖；如需重新识别请新建草稿';

test('F181 DRAFT 已保存人工校对后，四种 OCR 状态均隐藏识别/重试并显示锁态提示', async () => {
  const reviewed = {
    reviewed_by: 'manager1',
    reviewed_at: '2026-12-27T14:00:00',
  };
  const reviewedDrafts = [
    draftDetail(NOT_RUN_ID, {
      ...reviewed,
      source_document_no: 'DOC-OCR-F181-NOT-RUN',
      ocr_file: fileMeta('f181-not-run-ocr.jpg', '1'),
      has_ocr_file: true,
      rows: [ocrRow(ROW_A_ID, NOT_RUN_ID, 1, { remark: '人工保存的校对' })],
      row_count: 1,
      can_confirm: true,
    }),
    {
      ...UNAVAILABLE_DETAIL,
      ...reviewed,
      source_document_no: 'DOC-OCR-F181-UNAVAILABLE',
      rows: [ocrRow(ROW_A_ID, UNAVAILABLE_ID, 1, { remark: '人工保存的校对' })],
      row_count: 1,
      can_confirm: true,
    },
    {
      ...FAILED_DETAIL,
      ...reviewed,
      source_document_no: 'DOC-OCR-F181-FAILED',
    },
    {
      ...READY_DETAIL,
      ...reviewed,
      source_document_no: 'DOC-OCR-F181-OCR-DONE',
    },
  ];

  for (const detail of reviewedDrafts) {
    cleanup();
    resetServer();
    server.drafts = [summaryOf(detail)];
    server.details[detail.draft_id] = detail;
    await renderPageAndWait();
    const panel = await openWorkbench(detail.source_document_no);
    await openDraftFromHistory(panel, detail.source_document_no, detail.draft_id);

    const state = within(panel).getByTestId('prewarehouse-outbound-ocr-state');
    expect(state).toHaveAttribute('data-ocr-review-locked', 'true');
    expect(within(state).getByTestId('prewarehouse-outbound-ocr-review-lock'))
      .toHaveTextContent(F181_REVIEW_LOCK_HINT);
    expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
    expect(within(state).queryByText(/可稍后明确重试/)).toBeNull();
    expect(within(state).queryByText(/只有点击「识别脱敏图」/)).toBeNull();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-view-original')).toBeEnabled();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-view-ocr')).toBeEnabled();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
    expect(within(panel).getAllByTestId('prewarehouse-outbound-ocr-row').length).toBeGreaterThan(0);

    if (detail.ocr_status === 'UNAVAILABLE' || detail.ocr_status === 'FAILED') {
      expect(within(state).getByTestId('prewarehouse-outbound-ocr-recognize-error'))
        .toHaveTextContent(detail.ocr_error.message);
    }
    if (detail.ocr_status === 'OCR_DONE') {
      expect(state).toHaveTextContent('已识别，需逐行校对');
      expect(within(state).queryByTestId('prewarehouse-outbound-ocr-recognize-error')).toBeNull();
      expect(within(panel).getAllByTestId('prewarehouse-outbound-ocr-suggestion').length)
        .toBeGreaterThan(0);
      expect(within(panel).getByTestId('prewarehouse-outbound-ocr-raw')).toBeInTheDocument();
    }
    expect(postCalls).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
  }
});

test('F181 FAILED 草稿保存人工校对后隐藏重试并显示锁态，仍可编辑且确认只走 B177 confirm', async () => {
  server.drafts = [summaryOf(FAILED_DETAIL)];
  server.details[FAILED_ID] = FAILED_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-FAILED');
  await openDraftFromHistory(panel, 'DOC-OCR-FAILED', FAILED_ID);
  const state = within(panel).getByTestId('prewarehouse-outbound-ocr-state');
  expect(state).toHaveAttribute('data-ocr-review-locked', 'false');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'))
    .toHaveTextContent('重试识别');

  let remark = within(within(panel).getByTestId('prewarehouse-outbound-ocr-row'))
    .getByLabelText('备注');
  fireEvent.change(remark, { target: { value: '人工校对后保存' } });
  const savedFailed = {
    ...FAILED_DETAIL,
    rows: [{ ...FAILED_DETAIL.rows[0], remark: '人工校对后保存' }],
    can_confirm: true,
    reviewed_by: 'manager1',
    reviewed_at: '2026-12-27T14:10:00',
  };
  server.saveHandler = (draftId, payload) => {
    expect(draftId).toBe(FAILED_ID);
    expect(payload.rows[0].remark).toBe('人工校对后保存');
    server.details[FAILED_ID] = savedFailed;
    server.drafts = [summaryOf(savedFailed)];
    return okJson(savedFailed);
  };
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-save'));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
      .toHaveTextContent('草稿已保存');
  });

  expect(state).toHaveAttribute('data-ocr-review-locked', 'true');
  expect(within(state).getByTestId('prewarehouse-outbound-ocr-review-lock'))
    .toHaveTextContent(F181_REVIEW_LOCK_HINT);
  expect(within(state).queryByText(/可稍后明确重试/)).toBeNull();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeEnabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-view-original')).toBeEnabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-view-ocr')).toBeEnabled();
  remark = within(panel).getByLabelText('备注');
  expect(remark).toBeEnabled();
  expect(remark).toHaveValue('人工校对后保存');
  expect(putCalls).toHaveLength(1);
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button'));
  const dialog = await screen.findByRole('dialog', { name: '确认 OCR 草稿' });
  const confirmedFailed = {
    ...savedFailed,
    status: 'CONFIRMED',
    can_confirm: false,
    created_order_id: ORDER_ID,
    confirmed_by: 'manager1',
    confirmed_at: '2026-12-27T14:20:00',
  };
  server.details[FAILED_ID] = confirmedFailed;
  server.drafts = [summaryOf(confirmedFailed)];
  server.orderDetails[ORDER_ID] = ORDER_DETAIL;
  server.orders = [ORDER_DETAIL];
  server.confirmHandler = () => okJson({
    draft: confirmedFailed,
    order: { order_id: ORDER_ID, status: 'PENDING' },
  }, 201);
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-ocr-confirm-submit'));
  await waitFor(() => expect(orderDetailCalls(ORDER_ID)).toHaveLength(1));
  await waitFor(() => {
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-readonly-detail'))
      .toBeInTheDocument();
  });
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${FAILED_ID}/confirm`);
  expect(postCalls[0].payload).toBeNull();
  expect(putCalls).toHaveLength(1);
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
});

test('F181 重试回 409 OCR_REVIEW_LOCKED 后刷新同草稿、显示后端原因并锁态，不循环且保留人工保存内容', async () => {
  server.drafts = [summaryOf(FAILED_DETAIL)];
  server.details[FAILED_ID] = FAILED_DETAIL;
  await renderPageAndWait();
  const panel = await openWorkbench('DOC-OCR-FAILED');
  await openDraftFromHistory(panel, 'DOC-OCR-FAILED', FAILED_ID);
  const detailCallsBefore = detailCalls(FAILED_ID).length;
  const racedSaved = {
    ...FAILED_DETAIL,
    rows: [{ ...FAILED_DETAIL.rows[0], remark: '另一会话已保存的人工校对' }],
    can_confirm: true,
    reviewed_by: 'manager1',
    reviewed_at: '2026-12-27T14:30:00',
  };
  const backendReason = '该草稿已保存人工校对，不能再调用 OCR 覆盖；如需重新识别请新建草稿';
  server.recognizeHandler = () => {
    server.details[FAILED_ID] = racedSaved;
    server.drafts = [summaryOf(racedSaved)];
    return errorJson({
      message: backendReason,
      reason: 'OCR_REVIEW_LOCKED',
      draft_id: FAILED_ID,
      reviewed_by: 'manager1',
      reviewed_at: racedSaved.reviewed_at,
    }, 409);
  };
  fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'));

  await waitFor(() => {
    expect(detailCalls(FAILED_ID).length).toBeGreaterThan(detailCallsBefore);
  });
  const state = within(panel).getByTestId('prewarehouse-outbound-ocr-state');
  await waitFor(() => {
    expect(state).toHaveAttribute('data-ocr-review-locked', 'true');
  });
  expect(within(state).getByTestId('prewarehouse-outbound-ocr-review-lock'))
    .toHaveTextContent(F181_REVIEW_LOCK_HINT);
  expect(within(state).getByTestId('prewarehouse-outbound-ocr-recognize-error'))
    .toHaveTextContent(backendReason);
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  const remark = within(panel).getByLabelText('备注');
  await waitFor(() => expect(remark).toBeEnabled());
  expect(remark).toHaveValue('另一会话已保存的人工校对');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeEnabled();
  expect(putCalls).toHaveLength(0);
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${OCR_PATH}/${FAILED_ID}/recognize`);
  expect(postCalls[0].payload).toBeNull();
  await act(async () => {
    await Promise.resolve();
  });
  expect(postCalls).toHaveLength(1);
  expect(api.post).toHaveBeenCalledTimes(1);

  fireEvent.change(remark, { target: { value: '409 后继续人工编辑' } });
  expect(remark).toHaveValue('409 后继续人工编辑');
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-save')).toBeEnabled();
  expect(within(panel).getByTestId('prewarehouse-outbound-ocr-confirm-button')).toBeDisabled();
  expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
  expect(postCalls).toHaveLength(1);
});

test('F181 重试接口失败后 GET 刷新到 OCR_DONE 或最新 attempt 成功，清旧错误且不自动重试', async () => {
  const latestAttemptSuccess = {
    ...RECOGNIZED_DETAIL,
    ocr_status: 'FAILED',
    ocr_error: null,
  };
  for (const latestDetail of [RECOGNIZED_DETAIL, latestAttemptSuccess]) {
    cleanup();
    resetServer();
    server.drafts = [summaryOf(NOT_RUN_DETAIL)];
    server.details[NOT_RUN_ID] = NOT_RUN_DETAIL;
    await renderPageAndWait();
    const panel = await openWorkbench('DOC-OCR-NOT-RUN');
    await openDraftFromHistory(panel, 'DOC-OCR-NOT-RUN', NOT_RUN_ID);
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize')).toBeEnabled();
    const staleFailure = '本次识别请求失败，但最新结果已成功';
    server.recognizeHandler = () => {
      server.details[NOT_RUN_ID] = latestDetail;
      server.drafts = [summaryOf(latestDetail)];
      return errorJson({ message: staleFailure }, 503);
    };
    fireEvent.click(within(panel).getByTestId('prewarehouse-outbound-ocr-recognize'));
    const state = within(panel).getByTestId('prewarehouse-outbound-ocr-state');
    await waitFor(() => {
      expect(state).toHaveAttribute('data-ocr-status', 'OCR_DONE');
    });
    expect(state).toHaveAttribute('data-ocr-review-locked', 'false');
    expect(state).toHaveTextContent('已识别，需逐行校对');
    expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize-error')).toBeNull();
    expect(within(state).queryByText(staleFailure)).toBeNull();
    expect(within(panel).getByTestId('prewarehouse-outbound-ocr-notice'))
      .toHaveTextContent('识别完成，请逐行校对');
    expect(within(panel).queryByTestId('prewarehouse-outbound-ocr-recognize')).toBeNull();
    expect(within(panel).getAllByTestId('prewarehouse-outbound-ocr-row')).toHaveLength(2);
    expect(within(panel).getAllByTestId('prewarehouse-outbound-ocr-suggestion')).toHaveLength(2);
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].path).toBe(`${OCR_PATH}/${NOT_RUN_ID}/recognize`);
    expect(postCalls[0].payload).toBeNull();
    expect(putCalls).toHaveLength(0);
  }
});

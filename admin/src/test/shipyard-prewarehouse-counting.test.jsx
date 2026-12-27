import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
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

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseCounting from '../pages/ShipyardPrewarehouseCounting.jsx';

const ROUTE = '/shipyard-prewarehouse/counting';
const BASE = '/shipyard/prewarehouse/drawing-counting';
const NOTES_PATH = `${BASE}/delivery-notes`;
const SESSIONS_PATH = `${BASE}/sessions`;
const PHOTO_PATH = `${BASE}/label-photos`;
const OPEN_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const CLOSED_SESSION_ID = '22222222-2222-4222-8222-222222222222';
const CREATED_SESSION_ID = '33333333-3333-4333-8333-333333333333';
const PHOTO_1_ID = '66666666-6666-4666-8666-666666666666';
const PHOTO_2_ID = '77777777-7777-4777-8777-777777777777';
const EVENT_DRAWING_ID = '44444444-4444-4444-8444-444444444444';
const EVENT_MANUAL_ID = '55555555-5555-4555-8555-555555555555';
const RECEIPT_SPEC_1_ID = '99999999-9999-4999-8999-999999999991';
const RECEIPT_SPEC_2_ID = '99999999-9999-4999-8999-999999999992';
const RECEIPT_MANUAL_ID = '99999999-9999-4999-8999-999999999993';
const PHOTO_1 = {
  photo_id: PHOTO_1_ID,
  file_name: '吊牌-1.png',
  content_type: 'image/png',
  file_size: 2048,
  created_at: '2026-12-26T09:10:00',
};
const PHOTO_2 = {
  photo_id: PHOTO_2_ID,
  file_name: '吊牌-2.jpg',
  content_type: 'image/jpeg',
  file_size: 2359296,
  created_at: '2026-12-26T09:11:00',
};

const NOTE_OPEN = {
  session_id: OPEN_SESSION_ID,
  warehouse_id: 1,
  delivery_note_no: 'DN-168-A',
  status: 'OPEN',
  ship_nos: ['H-168-A', 'H-168-A2'],
  bucket_total: 5,
  bucket_registered: 3,
  bucket_unregistered: 2,
  line_total: 6,
  opened_by: 'manager1',
  opened_at: '2026-12-26T08:00:00',
  closed_by: null,
  closed_at: null,
  drawing_total: 'POISON-OLD-DRAWING-TOTAL',
  manual_total: 'POISON-OLD-MANUAL-TOTAL',
  inventory_quantity_total: 'POISON-OPEN-INVENTORY',
};

const NOTE_CLOSED = {
  session_id: CLOSED_SESSION_ID,
  warehouse_id: 1,
  delivery_note_no: 'DN-168-B',
  status: 'CLOSED',
  ship_nos: ['H-168-B'],
  bucket_total: 2,
  bucket_registered: 1,
  bucket_unregistered: 1,
  line_total: 4,
  opened_by: 'manager1',
  opened_at: '2026-12-26T08:10:00',
  closed_by: 'manager2',
  closed_at: '2026-12-26T08:30:00',
  actual_quantity_total: 'POISON-OLD-CLOSED-ACTUAL',
};

const NOTE_NOT_STARTED = {
  session_id: null,
  warehouse_id: 1,
  delivery_note_no: 'DN-168-C',
  status: 'NOT_STARTED',
  ship_nos: ['H-168-C'],
  bucket_total: 5,
  bucket_registered: 0,
  bucket_unregistered: 5,
  line_total: 6,
  opened_by: null,
  opened_at: null,
  closed_by: null,
  closed_at: null,
};

const NOTE_WAREHOUSE_2 = {
  ...NOTE_CLOSED,
  session_id: '88888888-8888-4888-8888-888888888888',
  warehouse_id: 2,
  delivery_note_no: 'DN-168-W2',
  ship_nos: ['H-168-W2'],
};

const TARGET_PALLET = {
  target_kind: 'PALLET',
  ship_no: 'H-168-A',
  pallet_no: 'P-168-1',
  drawing_no: null,
  item_name: null,
  full_quantity: '16.0000',
  registered: true,
  registration: { record_id: 'POISON-OLD-RECORD' },
  actual_quantity_total: 'POISON-OLD-OBJECT-ACTUAL',
  buckets: [
    {
      material_spec: '镀锌管 φ20',
      listed_quantity: '5.0000',
      item_names: ['物资甲'],
      drawing_nos: ['D-168-MULTI'],
      registered: true,
      receipt_id: RECEIPT_SPEC_1_ID,
      registered_quantity: '4.5000',
    },
    {
      material_spec: '托盘规格二',
      listed_quantity: '8.0000',
      item_names: ['物资乙'],
      drawing_nos: ['D-168-MULTI'],
      registered: true,
      receipt_id: RECEIPT_SPEC_2_ID,
      registered_quantity: '8.0000',
    },
    {
      material_spec: null,
      listed_quantity: '3.0000',
      item_names: ['物资乙'],
      drawing_nos: ['D-168-MULTI'],
      registered: false,
    },
  ],
};

const TARGET_DRAWING = {
  target_kind: 'DRAWING',
  ship_no: 'H-168-A2',
  pallet_no: null,
  drawing_no: 'D-168-NOPALLET',
  item_name: null,
  full_quantity: '7.5000',
  buckets: [
    {
      material_spec: '无托规格',
      listed_quantity: '7.5000',
      item_names: ['无托物资', '同名物资'],
      drawing_nos: ['D-168-NOPALLET'],
      registered: false,
    },
  ],
};

const TARGET_MANUAL = {
  target_kind: 'MANUAL',
  ship_no: 'H-168-A2',
  pallet_no: null,
  drawing_no: null,
  item_name: '无图号物资甲',
  full_quantity: '4.0000',
  buckets: [
    {
      material_spec: '手工规格',
      listed_quantity: '4.0000',
      item_names: ['无图号物资甲'],
      drawing_nos: [],
      registered: true,
      receipt_id: RECEIPT_MANUAL_ID,
      registered_quantity: '4.0000',
    },
  ],
};

const REGISTRATION_DRAWING = {
  event_id: EVENT_DRAWING_ID,
  entry_mode: 'DRAWING',
  reported_quantity: '12.5000',
  ship_no: 'H-168-A',
  pallet_no: null,
  drawing_no: 'D-168-MULTI',
  item_name: null,
  recorded_by: 'receiver1',
  recorded_at: '2026-12-26T09:11:12',
  allocations: [
    {
      receipt_id: RECEIPT_SPEC_1_ID,
      target_kind: 'PALLET',
      pallet_no: 'P-168-1',
      drawing_no: null,
      item_name: null,
      material_spec: '镀锌管 φ20',
      actual_quantity: '4.5000',
      actual_storage_location: 'A-01-02',
    },
    {
      receipt_id: RECEIPT_SPEC_2_ID,
      target_kind: 'PALLET',
      pallet_no: 'P-168-1',
      drawing_no: null,
      item_name: null,
      material_spec: '托盘规格二',
      actual_quantity: '8.0000',
      actual_storage_location: 'A-01-02',
    },
  ],
  label_photos: [PHOTO_1, PHOTO_2],
  record_id: 'POISON-OLD-REGISTRATION',
};

const REGISTRATION_MANUAL = {
  event_id: EVENT_MANUAL_ID,
  entry_mode: 'MANUAL',
  reported_quantity: '4.0000',
  ship_no: 'H-168-A2',
  pallet_no: null,
  drawing_no: null,
  item_name: '无图号物资甲',
  recorded_by: 'receiver2',
  recorded_at: '2026-12-26T09:22:33',
  allocations: [{
    receipt_id: RECEIPT_MANUAL_ID,
    target_kind: 'MANUAL',
    pallet_no: null,
    drawing_no: null,
    item_name: '无图号物资甲',
    material_spec: '手工规格',
    actual_quantity: '4.0000',
    actual_storage_location: 'M-01',
  }],
  label_photos: [],
};

const DETAIL_OPEN = {
  session: NOTE_OPEN,
  targets: [TARGET_DRAWING, TARGET_PALLET, TARGET_MANUAL],
  registrations: [REGISTRATION_DRAWING, REGISTRATION_MANUAL],
};

const DETAIL_OPEN_MOVED = {
  ...DETAIL_OPEN,
  registrations: DETAIL_OPEN.registrations.map((registration) => (
    registration.event_id === EVENT_DRAWING_ID
      ? {
        ...registration,
        reported_quantity: '13.0000',
        allocations: registration.allocations.map((allocation, index) => (
          index === 0 ? { ...allocation, actual_quantity: '5.0000' } : allocation
        )),
      }
      : registration
  )),
};

const CLOSED_TARGET_PALLET = {
  ...TARGET_PALLET,
  ship_no: 'H-168-B',
  pallet_no: 'P-168-CLOSED',
  buckets: TARGET_PALLET.buckets.slice(0, 1).map((bucket) => ({
    ...bucket,
    drawing_nos: ['D-168-CLOSED'],
  })),
  full_quantity: '5.0000',
};
const CLOSED_TARGET_DRAWING = {
  ...TARGET_DRAWING,
  ship_no: 'H-168-B',
  drawing_no: 'D-168-CLOSED-UNREGISTERED',
  buckets: TARGET_DRAWING.buckets.map((bucket) => ({
    ...bucket,
    drawing_nos: ['D-168-CLOSED-UNREGISTERED'],
  })),
};
const REGISTRATION_CLOSED = {
  ...REGISTRATION_DRAWING,
  event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  label_photos: [PHOTO_1],
  allocations: REGISTRATION_DRAWING.allocations.slice(0, 1),
  reported_quantity: '12.5000',
};
const DETAIL_CLOSED = {
  session: NOTE_CLOSED,
  targets: [CLOSED_TARGET_PALLET, CLOSED_TARGET_DRAWING],
  registrations: [REGISTRATION_CLOSED],
};

function pendingTarget(target) {
  return {
    ...target,
    buckets: target.buckets.map((bucket) => ({
      ...bucket,
      registered: false,
      receipt_id: undefined,
      registered_quantity: undefined,
    })),
  };
}

const DETAIL_CREATED = {
  session: {
    ...NOTE_NOT_STARTED,
    session_id: CREATED_SESSION_ID,
    status: 'OPEN',
    opened_by: 'manager1',
    opened_at: '2026-12-26T10:00:00',
  },
  targets: [TARGET_PALLET, TARGET_DRAWING, TARGET_MANUAL].map(pendingTarget),
  registrations: [],
};

let server;
let getCalls;
let postCalls;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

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

function okBlob(blob, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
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

function resetServer() {
  server = {
    notes: [NOTE_OPEN, NOTE_CLOSED, NOTE_NOT_STARTED],
    notesByWarehouse: null,
    sessions: {
      [OPEN_SESSION_ID]: DETAIL_OPEN,
      [CLOSED_SESSION_ID]: DETAIL_CLOSED,
    },
    notesFailures: 0,
    postFailures: 0,
    postHandler: null,
    sessionFailures: {},
    photoHandler: null,
    override: null,
    notesTotal: null,
  };
  getCalls = [];
  postCalls = [];
}

function notesForWarehouse(warehouseId) {
  if (server.notesByWarehouse && Object.hasOwn(server.notesByWarehouse, warehouseId)) {
    return server.notesByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.notes : [];
}

function handleGet(path, options) {
  const url = urlParts(path);
  if (server.override) {
    const result = server.override(path, url, options);
    if (result !== undefined && result !== null) return result;
  }
  if (url.pathname === NOTES_PATH) {
    if (server.notesFailures > 0) {
      server.notesFailures -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const notes = notesForWarehouse(warehouseId);
    return okJson({
      warehouse_id: Number(warehouseId),
      delivery_notes: notes,
      total: server.notesTotal ?? notes.length,
    });
  }
  if (url.pathname.startsWith(`${PHOTO_PATH}/`)) {
    const photoId = decodeURIComponent(url.pathname.slice(PHOTO_PATH.length + 1));
    if (server.photoHandler) return server.photoHandler(photoId, options);
    return okBlob(new Blob(['photo-bytes'], { type: 'image/png' }));
  }
  if (url.pathname.startsWith(`${SESSIONS_PATH}/`)) {
    const sessionId = decodeURIComponent(url.pathname.slice(SESSIONS_PATH.length + 1));
    if ((server.sessionFailures[sessionId] || 0) > 0) {
      server.sessionFailures[sessionId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.sessions[sessionId];
    if (!detail) return errorJson({ error: 'prewarehouse_drawing_count_session_not_found' }, 404);
    return okJson(detail);
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

function installMocks() {
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
  api.post.mockImplementation((path, body) => {
    postCalls.push({ path, body });
    if (path !== SESSIONS_PATH) throw new Error(`Unexpected api.post call: ${path}`);
    if (server.postHandler) {
      const result = server.postHandler(path, body);
      if (result !== undefined && result !== null) return result;
    }
    if (server.postFailures > 0) {
      server.postFailures -= 1;
      return errorJson({ error: 'Access denied' }, 403);
    }
    server.sessions[CREATED_SESSION_ID] = DETAIL_CREATED;
    server.notes = server.notes.map((note) => (
      note.delivery_note_no === body.delivery_note_no ? DETAIL_CREATED.session : note
    ));
    return okJson(DETAIL_CREATED, 201);
  });
}

function routerTree() {
  return (
    <MemoryRouter initialEntries={[ROUTE]}>
      <Routes>
        <Route path={ROUTE} element={<ShipyardPrewarehouseCounting />} />
        <Route path="/shipyard-prewarehouse" element={<h1>前置仓到货</h1>} />
      </Routes>
    </MemoryRouter>
  );
}

function renderPage() {
  return render(routerTree());
}

async function flush(turns = 8) {
  await act(async () => {
    for (let index = 0; index < turns; index += 1) {
      await Promise.resolve();
    }
  });
}

async function advance(ms) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

function rowFor(text) {
  return screen.getAllByText(text)
    .map((node) => node.closest('tr'))
    .find(Boolean);
}

function noteGetCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === NOTES_PATH);
}

function sessionGetCalls() {
  return getCalls.filter(({ path }) => {
    const pathname = urlParts(path).pathname;
    return pathname.startsWith(`${SESSIONS_PATH}/`) && !pathname.startsWith(PHOTO_PATH);
  });
}

function photoGetCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname.startsWith(`${PHOTO_PATH}/`));
}

function detailField(root, label) {
  return within(root).getByText(label).closest('.prewarehouse-detail-field');
}

function registeredDrawingRegistration(root) {
  return root.querySelector(
    `[data-testid="prewarehouse-counting-registration-event"][data-event-id="${EVENT_DRAWING_ID}"]`,
  );
}

function dialogByHeading(name) {
  return screen.getByRole('heading', { name }).closest('.modal');
}

function setVisibility(next) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => next,
  });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  resetServer();
  installMocks();
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => 'visible',
  });
  URL.createObjectURL = vi.fn(() => 'blob:f156-original');
  URL.revokeObjectURL = vi.fn();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
});

test('F168 首屏只请求对象规格进度：状态、对象规格 counts、行数与开始清点入口，无旧字段', async () => {
  renderPage();
  await flush();

  expect(getCalls.map(({ path }) => path)).toEqual([`${NOTES_PATH}?warehouse_id=1`]);
  expect(getCalls.some(({ path }) => path.startsWith('/shipyard/prewarehouse/counting'))).toBe(false);
  expect(screen.queryAllByRole('tab')).toHaveLength(0);
  expect(screen.queryByText('清单齐套')).toBeNull();
  expect(screen.getByRole('heading', { name: '前置仓清点' })).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-counting-disclaimer')).toHaveTextContent(
    '清点只反映本次到货；本次未登记不代表清单最终结论。',
  );
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '送货单号',
    '船号',
    '状态',
    '对象规格（已登记 / 未登记 / 共）',
    '物资行数',
    '操作',
  ]);

  const openRow = rowFor('DN-168-A');
  expect(openRow).toHaveTextContent('H-168-A、H-168-A2');
  expect(openRow).toHaveTextContent('登记中');
  expect(openRow).toHaveTextContent('3 / 2 / 5');
  expect(within(openRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  const closedRow = rowFor('DN-168-B');
  expect(closedRow).toHaveTextContent('已清点完毕');
  expect(closedRow).toHaveTextContent('1 / 1 / 2');

  const notStartedRow = rowFor('DN-168-C');
  expect(notStartedRow).toHaveTextContent('未开始');
  expect(notStartedRow).toHaveTextContent('0 / 5 / 5');
  expect(within(notStartedRow).getByRole('button', { name: '开始清点' })).toBeInTheDocument();
  expect(notStartedRow).not.toHaveTextContent('尚未开始，需在小程序开单登记');

  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '自动刷新中：每 5 秒',
  );
  expect(screen.getByTestId('prewarehouse-counting-last-updated')).toHaveTextContent(
    /^最近更新：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
  );
  const pageText = screen.getByTestId('prewarehouse-counting-page').textContent;
  expect(pageText).not.toMatch(/POISON|undefined|null|NaN/);
  expect(pageText).not.toMatch(/图号组（已登记|无图号物资（已登记|托盘（已登记|无托盘货池|实际在库|清单齐套/);
  expect(api.post).not.toHaveBeenCalled();
});

test('F168 NOT_STARTED 打开时先 POST sessions，再显示对象规格详情并刷新为登记中；不调用登记或关闭', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-C')).getByRole('button', { name: '开始清点' }));
  await flush(14);

  expect(postCalls).toEqual([{
    path: SESSIONS_PATH,
    body: { warehouse_id: 1, delivery_note_no: 'DN-168-C' },
  }]);
  expect(noteGetCalls().length).toBeGreaterThanOrEqual(2);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-168-C',
  })).toBeInTheDocument();
  expect(detailField(dialog, '对象规格（已登记 / 未登记 / 共）')).toHaveTextContent('0 / 5 / 5');
  expect(detailField(dialog, '物资行数')).toHaveTextContent('6');
  expect(detailField(dialog, '开单人')).toHaveTextContent('manager1');
  expect(detailField(dialog, '结束人')).toHaveTextContent('—');
  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-targets'))
    .toHaveTextContent('待登记对象规格（5 个桶）');
  expect(within(dialog).getAllByTestId('prewarehouse-counting-registration-state')
    .every((node) => node.textContent === '未登记')).toBe(true);
  expect(within(dialog).getByTestId('prewarehouse-counting-registered-targets'))
    .toHaveTextContent('暂无已登记对象规格。');
  expect(within(dialog).getByTestId('prewarehouse-counting-registered-events'))
    .toHaveTextContent('暂无已登记事件。');
  expect(within(dialog).queryByTestId('prewarehouse-counting-registration-event')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-label-photos-empty')).toBeNull();
  expect(within(rowFor('DN-168-C')).getByRole('button', { name: '查看详情' })).toBeInTheDocument();
  expect(rowFor('DN-168-C')).toHaveTextContent('登记中');
  const sessionCalls = sessionGetCalls();
  expect(sessionCalls).toHaveLength(1);
  expect(urlParts(sessionCalls[0].path).pathname).toBe(`${SESSIONS_PATH}/${CREATED_SESSION_ID}`);
  expect(api.post.mock.calls.every(([path]) => path === SESSIONS_PATH)).toBe(true);
  expect(postCalls.some(({ path }) => /registrations|close|label-photos/.test(path))).toBe(false);
});

test('F168 打开未开始送货单失败时本地提示可重试，成功前不伪造空 targets', async () => {
  server.postFailures = 1;
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-C')).getByRole('button', { name: '开始清点' }));
  await flush(10);

  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('alert')).toHaveTextContent('无法打开清点详情 → 请检查权限或网络后重试。');
  expect(within(dialog).queryByTestId('prewarehouse-counting-target')).toBeNull();
  expect(sessionGetCalls()).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await flush(14);
  dialog = screen.getByRole('dialog');
  expect(postCalls).toHaveLength(2);
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-targets'))
    .toHaveTextContent('待登记对象规格（5 个桶）');
});

test('F168 会话详情按 target/bucket 分待登记与已登记，事件含多 allocation/多图，空规格正常', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);

  expect(api.post).not.toHaveBeenCalled();
  expect(sessionGetCalls()).toHaveLength(1);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-168-A',
  })).toBeInTheDocument();
  expect(detailField(dialog, '对象规格（已登记 / 未登记 / 共）')).toHaveTextContent('3 / 2 / 5');
  expect(detailField(dialog, '物资行数')).toHaveTextContent('6');
  expect(detailField(dialog, '开单人')).toHaveTextContent('manager1');
  expect(detailField(dialog, '开单时间').querySelector('.prewarehouse-detail-value'))
    .toHaveTextContent(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  expect(detailField(dialog, '结束人')).toHaveTextContent('—');

  const pendingSection = within(dialog).getByTestId('prewarehouse-counting-unregistered-targets');
  const registeredSection = within(dialog).getByTestId('prewarehouse-counting-registered-targets');
  const eventsSection = within(dialog).getByTestId('prewarehouse-counting-registered-events');
  expect(pendingSection).toHaveTextContent('待登记对象规格（2 个桶）');
  expect(registeredSection).toHaveTextContent('已登记对象规格（3 个桶）');
  expect(eventsSection).toHaveTextContent('已登记事件（2）');
  expect(within(dialog).getAllByTestId('prewarehouse-counting-target')).toHaveLength(4);
  expect(within(dialog).getAllByTestId('prewarehouse-counting-bucket')).toHaveLength(5);

  const pendingPallet = pendingSection.querySelector(
    '[data-testid="prewarehouse-counting-target"][data-target-kind="PALLET"][data-registered="false"]',
  );
  expect(pendingPallet).not.toBeNull();
  expect(within(pendingPallet).getByText('托盘')).toBeInTheDocument();
  expect(within(pendingPallet).getAllByText('P-168-1').length).toBeGreaterThan(0);
  expect(pendingPallet).toHaveTextContent('H-168-A');
  expect(pendingPallet).toHaveTextContent('当前区桶数：1');
  expect(pendingPallet).toHaveTextContent('清单合计 16');
  expect(within(pendingPallet).queryByText('镀锌管 φ20')).toBeNull();
  const emptySpecRow = within(pendingPallet).getByText('未填规格').closest('tr');
  expect(within(emptySpecRow).getByText('3')).toBeInTheDocument();
  expect(within(emptySpecRow).getByText('未登记')).toBeInTheDocument();
  expect(within(emptySpecRow).getByText('—')).toBeInTheDocument();
  expect(emptySpecRow).toHaveTextContent('物资乙');
  expect(emptySpecRow).toHaveTextContent('D-168-MULTI');

  const pendingDrawing = pendingSection.querySelector(
    '[data-testid="prewarehouse-counting-target"][data-target-kind="DRAWING"]',
  );
  expect(pendingDrawing).not.toBeNull();
  expect(pendingDrawing.querySelector('.prewarehouse-counting-object-kind'))
    .toHaveTextContent('图号');
  expect(within(pendingDrawing).getAllByText('D-168-NOPALLET').length).toBeGreaterThan(0);
  expect(pendingDrawing).toHaveTextContent('H-168-A2');
  expect(pendingDrawing).toHaveTextContent('清单合计 7.5');
  const drawingBucketRow = within(pendingDrawing).getByText('无托规格').closest('tr');
  expect(drawingBucketRow).toHaveTextContent('7.5');
  expect(drawingBucketRow).toHaveTextContent('无托物资、同名物资');
  expect(drawingBucketRow).toHaveTextContent('D-168-NOPALLET');
  expect(within(drawingBucketRow).getByText('未登记')).toBeInTheDocument();

  const registeredPallet = registeredSection.querySelector(
    '[data-testid="prewarehouse-counting-target"][data-target-kind="PALLET"]',
  );
  expect(registeredPallet).not.toBeNull();
  expect(within(registeredPallet).getByText('托盘')).toBeInTheDocument();
  expect(registeredPallet).toHaveTextContent('清单合计 16');
  const registeredBucketRows = within(registeredPallet)
    .getAllByTestId('prewarehouse-counting-bucket');
  expect(registeredBucketRows).toHaveLength(2);
  const specOneRow = within(registeredPallet).getByText('镀锌管 φ20').closest('tr');
  expect(within(specOneRow).getByText('5')).toBeInTheDocument();
  expect(within(specOneRow).getByText('4.5')).toBeInTheDocument();
  expect(within(specOneRow).getByText('已登记')).toBeInTheDocument();
  const specTwoRow = within(registeredPallet).getByText('托盘规格二').closest('tr');
  expect(within(specTwoRow).getAllByText('8')).toHaveLength(2);
  expect(within(specTwoRow).getByText('已登记')).toBeInTheDocument();

  const manualTarget = registeredSection.querySelector(
    '[data-testid="prewarehouse-counting-target"][data-target-kind="MANUAL"]',
  );
  expect(within(manualTarget).getByText('物资')).toBeInTheDocument();
  expect(within(manualTarget).getAllByText('无图号物资甲').length).toBeGreaterThan(0);
  expect(manualTarget).toHaveTextContent('清单合计 4');
  const manualBucketRow = within(manualTarget).getByText('手工规格').closest('tr');
  expect(within(manualBucketRow).getAllByText('4')).toHaveLength(2);
  expect(within(manualBucketRow).getByText('已登记')).toBeInTheDocument();

  const drawingEvent = eventsSection.querySelector(
    `[data-testid="prewarehouse-counting-registration-event"][data-event-id="${EVENT_DRAWING_ID}"]`,
  );
  expect(drawingEvent).not.toBeNull();
  expect(detailField(drawingEvent, '事件号')).toHaveTextContent(EVENT_DRAWING_ID);
  expect(detailField(drawingEvent, '登记方式')).toHaveTextContent('图号登记');
  expect(detailField(drawingEvent, '船号')).toHaveTextContent('H-168-A');
  expect(detailField(drawingEvent, '选择键')).toHaveTextContent('D-168-MULTI');
  expect(detailField(drawingEvent, '上报实收数量')).toHaveTextContent('12.5');
  expect(detailField(drawingEvent, '登记人')).toHaveTextContent('receiver1');
  expect(detailField(drawingEvent, '登记时间')).toHaveTextContent('2026-12-26 09:11:12');
  const allocationTable = within(drawingEvent).getByTestId('prewarehouse-counting-allocation-table');
  expect(within(allocationTable).getAllByRole('columnheader').map((node) => node.textContent))
    .toEqual(['对象', '物资规格', '实收数量', '实际库位', '收货号']);
  const allocationRows = within(allocationTable).getAllByTestId('prewarehouse-counting-allocation');
  expect(allocationRows).toHaveLength(2);
  expect(allocationRows[0]).toHaveTextContent('托盘 · P-168-1');
  expect(allocationRows[0]).toHaveTextContent('镀锌管 φ20');
  expect(allocationRows[0]).toHaveTextContent('4.5');
  expect(allocationRows[0]).toHaveTextContent('A-01-02');
  expect(allocationRows[0]).toHaveTextContent(RECEIPT_SPEC_1_ID);
  expect(allocationRows[1]).toHaveTextContent('托盘规格二');
  expect(allocationRows[1]).toHaveTextContent('8');
  expect(allocationRows[1]).toHaveTextContent(RECEIPT_SPEC_2_ID);
  expect(within(drawingEvent).getAllByTestId('prewarehouse-label-photo-item')
    .map((node) => node.textContent)).toEqual([
    expect.stringContaining('吊牌-1.png'),
    expect.stringContaining('吊牌-2.jpg'),
  ]);
  expect(within(drawingEvent).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }))
    .toBeInTheDocument();
  expect(within(drawingEvent).getByRole('button', { name: '查看吊牌原图 吊牌-2.jpg' }))
    .toBeInTheDocument();

  const manualEvent = eventsSection.querySelector(
    `[data-testid="prewarehouse-counting-registration-event"][data-event-id="${EVENT_MANUAL_ID}"]`,
  );
  expect(manualEvent).not.toBeNull();
  expect(detailField(manualEvent, '登记方式')).toHaveTextContent('物资登记');
  expect(detailField(manualEvent, '选择键')).toHaveTextContent('无图号物资甲');
  expect(detailField(manualEvent, '上报实收数量')).toHaveTextContent('4');
  const manualAllocation = within(manualEvent).getByTestId('prewarehouse-counting-allocation');
  expect(manualAllocation).toHaveTextContent('物资 · 无图号物资甲');
  expect(manualAllocation).toHaveTextContent('手工规格');
  expect(manualAllocation).toHaveTextContent('M-01');
  expect(within(manualEvent).getByTestId('prewarehouse-label-photos-empty'))
    .toHaveTextContent('无吊牌照片');

  const text = dialog.textContent;
  expect(text).not.toMatch(/POISON|undefined|null|NaN|二维码|解析/);
  expect(text).not.toMatch(/图号组|无图号物资组|无托盘货池|预期明细|清单齐套/);
  expect(within(dialog).queryByTestId('prewarehouse-counting-group-lines')).toBeNull();
});

test('F168 关闭后的图号组详情仍可鉴权查看吊牌原图：Blob URL、关闭 revoke、无公开图片地址', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-B')).getByRole('button', { name: '查看详情' }));
  await flush(10);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('已清点完毕')).toBeInTheDocument();
  expect(detailField(dialog, '结束人')).toHaveTextContent('manager2');

  fireEvent.click(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }));
  await flush(12);
  const photoDialog = dialogByHeading('吊牌原图 · 吊牌-1.png');
  const image = within(photoDialog).getByRole('img', { name: '吊牌原图 吊牌-1.png' });
  expect(image).toHaveAttribute('src', 'blob:f156-original');
  expect(image.getAttribute('src')).not.toContain('/api/');
  expect(photoGetCalls()).toHaveLength(1);
  expect(urlParts(photoGetCalls()[0].path).pathname).toBe(`${PHOTO_PATH}/${PHOTO_1_ID}`);
  expect(photoGetCalls()[0].options).toMatchObject({
    cache: 'no-store',
    silentPermissionDenied: true,
  });
  expect(photoGetCalls()[0].options.signal).toBeTruthy();
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.createObjectURL.mock.calls[0][0].size).toBeGreaterThan(0);

  fireEvent.click(within(photoDialog).getByRole('button', { name: '关闭', exact: true }));
  await flush();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:f156-original');
  expect(screen.queryByRole('heading', { name: '吊牌原图 · 吊牌-1.png' })).toBeNull();
  expect(screen.getByRole('dialog')).toBeInTheDocument();

  URL.createObjectURL.mockReturnValueOnce('blob:f156-second');
  fireEvent.click(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }));
  await flush(10);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
  cleanup();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:f156-second');
});

test('F168 原图 403/404/网络失败均为本地可读提示且不露原文，重试成功', async () => {
  const outcomes = [403, 404, new Error('token=raw-secret stack-secret'), 'ok'];
  server.photoHandler = async () => {
    const outcome = outcomes.shift();
    if (outcome instanceof Error) throw outcome;
    if (outcome === 'ok') return okBlob(new Blob(['photo-bytes'], { type: 'image/png' }));
    return { ok: false, status: outcome };
  };
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-B')).getByRole('button', { name: '查看详情' }));
  await flush(10);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }));
  await flush(10);

  let photoDialog = dialogByHeading('吊牌原图 · 吊牌-1.png');
  expect(within(photoDialog).getByRole('alert'))
    .toHaveTextContent('当前账号无权查看这张吊牌原图 → 请联系管理员。');
  expect(photoDialog).not.toHaveTextContent(/token|stack-secret|raw-secret|Authorization/);

  fireEvent.click(within(photoDialog).getByRole('button', { name: '重试' }));
  await flush(10);
  photoDialog = dialogByHeading('吊牌原图 · 吊牌-1.png');
  expect(within(photoDialog).getByRole('alert'))
    .toHaveTextContent('吊牌原图不存在或已删除 → 请刷新后重试。');

  fireEvent.click(within(photoDialog).getByRole('button', { name: '重试' }));
  await flush(10);
  photoDialog = dialogByHeading('吊牌原图 · 吊牌-1.png');
  expect(within(photoDialog).getByRole('alert'))
    .toHaveTextContent('原图加载失败 → 请点击「重试」再试。');
  expect(photoDialog).not.toHaveTextContent('token=raw-secret');

  fireEvent.click(within(photoDialog).getByRole('button', { name: '重试' }));
  await flush(10);
  photoDialog = dialogByHeading('吊牌原图 · 吊牌-1.png');
  expect(within(photoDialog).queryByRole('alert')).toBeNull();
  expect(within(photoDialog).getByRole('img', { name: '吊牌原图 吊牌-1.png' }))
    .toHaveAttribute('src', 'blob:f156-original');
  expect(photoGetCalls()).toHaveLength(4);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
});

test('F168 原图加载中关闭或切换详情时阻断迟到响应，不创建 Blob URL', async () => {
  const pending = deferred();
  server.photoHandler = () => pending.promise;
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-B')).getByRole('button', { name: '查看详情' }));
  await flush(10);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }));
  await flush(4);
  const photoDialog = dialogByHeading('吊牌原图 · 吊牌-1.png');
  expect(within(photoDialog).getByRole('status')).toHaveTextContent('正在加载原图…');

  fireEvent.click(within(photoDialog).getByRole('button', { name: '关闭', exact: true }));
  await flush();
  pending.resolve(okBlob(new Blob(['late-bytes'], { type: 'image/png' })));
  await flush(10);
  expect(screen.queryByRole('heading', { name: '吊牌原图 · 吊牌-1.png' })).toBeNull();
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  const secondPending = deferred();
  server.photoHandler = () => secondPending.promise;
  fireEvent.click(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }));
  await flush(4);
  fireEvent.click(within(rowFor('DN-168-C')).getByRole('button', { name: '开始清点' }));
  await flush(10);
  expect(screen.queryByRole('heading', { name: '吊牌原图 · 吊牌-1.png' })).toBeNull();
  secondPending.resolve(okBlob(new Blob(['late-detail-bytes'], { type: 'image/png' })));
  await flush(10);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: '送货单清点详情 · DN-168-C' })).toBeInTheDocument();
});

test('F168 自动轮询按上一轮完成再排下一轮，更新列表并刷新打开的登记中详情', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  expect(noteGetCalls()).toHaveLength(1);
  expect(sessionGetCalls()).toHaveLength(1);
  expect(registeredDrawingRegistration(screen.getByRole('dialog'))).toHaveTextContent('12.5');

  server.notes = server.notes.map((note) => (
    note.delivery_note_no === 'DN-168-A'
        ? { ...note, bucket_registered: 5, bucket_unregistered: 0 }
      : note
  ));
  server.sessions[OPEN_SESSION_ID] = DETAIL_OPEN_MOVED;
  const pending = deferred();
  server.override = (path) => {
    if (urlParts(path).pathname === NOTES_PATH) return pending.promise;
    return null;
  };
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(2);
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(2);

  pending.resolve(okJson({
    warehouse_id: 1,
    delivery_notes: server.notes,
    total: 3,
  }));
  await flush(16);
  expect(noteGetCalls()).toHaveLength(2);
  expect(sessionGetCalls()).toHaveLength(2);
  expect(rowFor('DN-168-A')).toHaveTextContent('5 / 0 / 5');
  expect(registeredDrawingRegistration(screen.getByRole('dialog'))).toHaveTextContent('13');

  server.override = null;
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(3);
});

test('F168 轮询失败保留上次成功列表并可重试，全部关闭后停止自动刷新，手动刷新仍可用', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  expect(noteGetCalls()).toHaveLength(1);

  server.notesFailures = 1;
  await advance(5000);
  expect(rowFor('DN-168-A')).toHaveTextContent('3 / 2 / 5');
  expect(screen.getByRole('alert')).toHaveTextContent('刷新失败，已保留上次成功数据 → 可点击「重试」。');
  expect(screen.queryByTestId('prewarehouse-counting-progress-empty')).toBeNull();

  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
  await flush(12);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(rowFor('DN-168-A')).toHaveTextContent('3 / 2 / 5');
  const beforeAllClosed = noteGetCalls().length;

  server.notes = server.notes.map((note) => ({
    ...note,
    status: 'CLOSED',
    closed_by: 'manager2',
    closed_at: '2026-12-26T09:30:00',
  }));
  await advance(5000);
  expect(noteGetCalls().length).toBe(beforeAllClosed + 1);
  expect(rowFor('DN-168-A')).toHaveTextContent('已清点完毕');
  expect(screen.getByTestId('prewarehouse-counting-refresh-status'))
    .toHaveTextContent('送货单均已清点完毕，自动刷新已停止');
  const afterClosed = noteGetCalls().length;
  await advance(15000);
  expect(noteGetCalls().length).toBe(afterClosed);

  fireEvent.click(screen.getByRole('button', { name: '刷新', exact: true }));
  await flush(10);
  expect(noteGetCalls().length).toBe(afterClosed + 1);
});

test('F168 页面隐藏暂停定时器并隔离迟到响应，恢复可见后立即刷新；关闭详情后迟到结果不覆盖', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  const pending = deferred();
  server.notes = server.notes.map((note) => (
    note.delivery_note_no === 'DN-168-A'
      ? { ...note, bucket_registered: 5, bucket_unregistered: 0 }
      : note
  ));
  server.override = (path) => {
    if (urlParts(path).pathname === NOTES_PATH) return pending.promise;
    return null;
  };
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(2);
  setVisibility('hidden');
  expect(screen.getByTestId('prewarehouse-counting-refresh-status'))
    .toHaveTextContent('页面不可见，自动刷新已暂停');
  pending.resolve(okJson({ warehouse_id: 1, delivery_notes: server.notes, total: 3 }));
  await flush(12);
  expect(rowFor('DN-168-A')).toHaveTextContent('3 / 2 / 5');
  await advance(15000);
  expect(noteGetCalls()).toHaveLength(2);

  server.override = null;
  setVisibility('visible');
  await flush(14);
  expect(noteGetCalls()).toHaveLength(3);
  expect(rowFor('DN-168-A')).toHaveTextContent('5 / 0 / 5');

  const detailPending = deferred();
  server.override = (path) => {
    if (urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}`) {
      return detailPending.promise;
    }
    return null;
  };
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(4);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await flush();
  detailPending.resolve(okJson(DETAIL_OPEN_MOVED));
  await flush(12);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('F168 切仓按 warehouseId 重挂载：清空旧行/旧详情并只请求新仓；重试失败保留旧详情', async () => {
  vi.useFakeTimers();
  const view = renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  expect(screen.getByRole('dialog')).toBeInTheDocument();

  warehouseState.warehouseId = 2;
  server.notesByWarehouse = { 2: [NOTE_WAREHOUSE_2] };
  view.rerender(routerTree());
  await flush(12);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('DN-168-A')).toBeNull();
  expect(rowFor('DN-168-W2')).toHaveTextContent('已清点完毕');
  const lastNotesCall = noteGetCalls().at(-1);
  expect(urlParts(lastNotesCall.path).searchParams.get('warehouse_id')).toBe('2');

  warehouseState.warehouseId = 1;
  view.rerender(routerTree());
  await flush(12);
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  const dialog = screen.getByRole('dialog');
  expect(registeredDrawingRegistration(dialog)).toHaveTextContent('12.5');

  server.sessionFailures[OPEN_SESSION_ID] = 1;
  server.notes = [NOTE_OPEN];
  await advance(5000);
  expect(registeredDrawingRegistration(screen.getByRole('dialog'))).toHaveTextContent('12.5');
  expect(within(screen.getByRole('dialog')).getByRole('alert'))
    .toHaveTextContent('详情刷新失败，已保留上次成功数据 → 可点击「重试」。');
});

test('F168 英文界面切换状态/分组/照片提示，不再出现旧齐套文案或二维码解析入口', async () => {
  await i18n.changeLanguage('en');
  renderPage();
  await flush();
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    'Delivery note',
    'Ship numbers',
    'Status',
    'Object specifications (registered / unregistered / total)',
    'Source lines',
    'Action',
  ]);
  expect(rowFor('DN-168-A')).toHaveTextContent('Counting');
  expect(rowFor('DN-168-B')).toHaveTextContent('Counting complete');
  expect(within(rowFor('DN-168-C')).getByRole('button', { name: 'Start counting' })).toBeInTheDocument();
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: 'View details' }));
  await flush(12);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getAllByText('Drawing').length).toBeGreaterThan(0);
  expect(within(dialog).getAllByText('Specification not filled').length).toBeGreaterThan(0);
  expect(within(dialog).getAllByText('No label photos').length).toBeGreaterThan(0);
  expect(within(dialog).getByRole('button', { name: 'View label original 吊牌-1.png' }))
    .toBeInTheDocument();
  expect(dialog.textContent).not.toMatch(/Drawing group|No pallet number|清单齐套|二维码|QR code|decode/i);
});


test('F168 首屏送货单加载中显示加载态，不提前显示空列表；成功后进入列表', async () => {
  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === NOTES_PATH ? pending.promise : null
  );
  renderPage();
  await flush(3);
  expect(screen.getAllByText('正在加载送货单进度…').length).toBeGreaterThan(0);
  expect(screen.queryByTestId('prewarehouse-counting-progress-empty')).toBeNull();
  expect(screen.queryByText('DN-168-A')).toBeNull();

  pending.resolve(okJson({ warehouse_id: 1, delivery_notes: server.notes, total: 3 }));
  await flush(12);
  expect(rowFor('DN-168-A')).toBeInTheDocument();
  expect(screen.queryAllByText('正在加载送货单进度…')).toHaveLength(0);
});

test('F168 首屏加载失败显示本地错误和重试，重试成功后恢复列表', async () => {
  server.notesFailures = 1;
  renderPage();
  await flush(10);
  expect(screen.getByRole('alert')).toHaveTextContent(
    '送货单进度加载失败 → 请点击「重试」再试。',
  );
  expect(screen.queryByText('DN-168-A')).toBeNull();
  expect(noteGetCalls()).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await flush(12);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(rowFor('DN-168-A')).toBeInTheDocument();
  expect(noteGetCalls()).toHaveLength(2);
});

test('F168 空仓显示空态和前往前置仓到货动作，自动轮询停止且没有 POST', async () => {
  server.notes = [];
  renderPage();
  await flush(10);
  const empty = screen.getByTestId('prewarehouse-counting-progress-empty');
  expect(empty).toHaveTextContent('当前仓库暂无待清点的送货单。');
  expect(within(empty).getByRole('link', { name: '前往前置仓到货' }))
    .toHaveAttribute('href', '/shipyard-prewarehouse');
  expect(screen.getByTestId('prewarehouse-counting-refresh-status'))
    .toHaveTextContent('送货单均已清点完毕，自动刷新已停止');
  expect(screen.queryAllByRole('button', { name: '查看详情' })).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
});

test('F168 手动刷新在空闲时可立即重新 GET delivery-notes', async () => {
  renderPage();
  await flush();
  expect(noteGetCalls()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '刷新', exact: true }));
  await flush(12);
  expect(noteGetCalls()).toHaveLength(2);
  expect(noteGetCalls().at(-1).path).toBe(`${NOTES_PATH}?warehouse_id=1`);
  expect(screen.getByTestId('prewarehouse-counting-last-updated'))
    .toHaveTextContent(/^最近更新：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test('F168 CLOSED 详情不随列表轮询自动 GET 详情，画面保持已加载结果', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-168-B')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  expect(sessionGetCalls()).toHaveLength(1);
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('12.5');

  server.sessions[CLOSED_SESSION_ID] = {
    ...DETAIL_CLOSED,
    registrations: DETAIL_CLOSED.registrations.map((registration) => (
      { ...registration, reported_quantity: '987654.0000' }
    )),
  };
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(2);
  expect(sessionGetCalls()).toHaveLength(1);
  expect(dialog).not.toHaveTextContent('987654');
  expect(dialog).toHaveTextContent('12.5');
});

test('F168 隐藏中断详情请求，恢复可见后自动续取并用同一会话填充详情', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}` ? pending.promise : null
  );
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(4);
  expect(screen.getByRole('dialog')).toHaveTextContent('正在加载清点详情…');
  setVisibility('hidden');
  await flush();
  pending.resolve(okJson(DETAIL_OPEN));
  await flush(12);
  expect(screen.getByRole('dialog')).not.toHaveTextContent('D-168-MULTI');

  server.override = null;
  setVisibility('visible');
  await flush(30);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getAllByTestId('prewarehouse-counting-target')).toHaveLength(4);
  expect(within(dialog).getAllByTestId('prewarehouse-counting-registration-event')).toHaveLength(2);
  expect(dialog).toHaveTextContent('D-168-MULTI');
  expect(dialog).toHaveTextContent('12.5');
});

test('F168 吊牌元数据展示不提前发原图请求；只有点击按钮才 GET 受保护原字节', async () => {
  renderPage();
  await flush();
  expect(photoGetCalls()).toHaveLength(0);
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' })).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-2.jpg' })).toBeInTheDocument();
  expect(photoGetCalls()).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test('F168 切仓时旧仓慢速首屏响应不覆盖新仓进展', async () => {
  const pending = deferred();
  server.override = (path, url) => (
    url.pathname === NOTES_PATH && url.searchParams.get('warehouse_id') === '1'
      ? pending.promise
      : null
  );
  const view = renderPage();
  await flush(4);
  expect(screen.getAllByText('正在加载送货单进度…').length).toBeGreaterThan(0);
  warehouseState.warehouseId = 2;
  server.notesByWarehouse = { 2: [NOTE_WAREHOUSE_2] };
  server.override = null;
  view.rerender(routerTree());
  await flush(16);
  expect(rowFor('DN-168-W2')).toBeInTheDocument();
  pending.resolve(okJson({ warehouse_id: 1, delivery_notes: server.notes, total: 3 }));
  await flush(12);
  expect(rowFor('DN-168-W2')).toBeInTheDocument();
  expect(screen.queryByText('DN-168-A')).toBeNull();
});

test('F168 NOT_STARTED 加载中重复点击只发一次 POST，完成后仍显示详情', async () => {
  renderPage();
  await flush();
  const pending = deferred();
  server.postHandler = () => pending.promise;
  const button = within(rowFor('DN-168-C')).getByRole('button', { name: '开始清点' });
  fireEvent.click(button);
  await flush(3);
  fireEvent.click(button);
  await flush(3);
  expect(postCalls).toHaveLength(1);
  expect(screen.getByRole('dialog')).toHaveTextContent('正在加载清点详情…');

  server.sessions[CREATED_SESSION_ID] = DETAIL_CREATED;
  server.notes = server.notes.map((note) => (
    note.delivery_note_no === 'DN-168-C' ? DETAIL_CREATED.session : note
  ));
  pending.resolve(okJson(DETAIL_CREATED, 201));
  await flush(16);
  expect(screen.getByRole('dialog')).toHaveTextContent(`送货单清点详情 · DN-168-C`);
  expect(rowFor('DN-168-C')).toHaveTextContent('登记中');
});

test('F168 详情 GET 首次失败显示可读错误与重试，重试后显示真实 groups', async () => {
  renderPage();
  await flush();
  server.sessionFailures[OPEN_SESSION_ID] = 1;
  fireEvent.click(within(rowFor('DN-168-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('送货单清点详情加载失败 → 请点击「重试」再试。');
  expect(within(dialog).queryByTestId('prewarehouse-counting-target')).toBeNull();
  expect(sessionGetCalls()).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await flush(14);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(within(dialog).getAllByTestId('prewarehouse-counting-target')).toHaveLength(4);
  expect(within(dialog).getAllByTestId('prewarehouse-counting-registration-event')).toHaveLength(2);
  expect(dialog).toHaveTextContent('D-168-MULTI');
  expect(sessionGetCalls()).toHaveLength(2);
});

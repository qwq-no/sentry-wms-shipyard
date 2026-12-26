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
const RECORD_DRAWING_ID = '44444444-4444-4444-8444-444444444444';
const RECORD_MANUAL_ID = '55555555-5555-4555-8555-555555555555';
const PHOTO_1_ID = '66666666-6666-4666-8666-666666666666';
const PHOTO_2_ID = '77777777-7777-4777-8777-777777777777';
const IMPORT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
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
  delivery_note_no: 'DN-156-A',
  status: 'OPEN',
  ship_nos: ['H-156-A', 'H-156-A2'],
  drawing_total: 2,
  drawing_registered: 1,
  drawing_unregistered: 1,
  manual_total: 1,
  manual_registered: 1,
  manual_unregistered: 0,
  line_total: 6,
  opened_by: 'manager1',
  opened_at: '2026-12-26T08:00:00',
  closed_by: null,
  closed_at: null,
  pallet_registered: 'POISON-OLD-PALLET',
  pool_registered: 'POISON-OLD-POOL',
  inventory_quantity_total: 'POISON-OPEN-INVENTORY',
};

const NOTE_CLOSED = {
  session_id: CLOSED_SESSION_ID,
  warehouse_id: 1,
  delivery_note_no: 'DN-156-B',
  status: 'CLOSED',
  ship_nos: ['H-156-B'],
  drawing_total: 1,
  drawing_registered: 1,
  drawing_unregistered: 0,
  manual_total: 1,
  manual_registered: 0,
  manual_unregistered: 1,
  line_total: 4,
  opened_by: 'manager1',
  opened_at: '2026-12-26T08:10:00',
  closed_by: 'manager2',
  closed_at: '2026-12-26T08:30:00',
  actual_quantity_total: 'POISON-CLOSED-ACTUAL',
};

const NOTE_NOT_STARTED = {
  session_id: null,
  warehouse_id: 1,
  delivery_note_no: 'DN-156-C',
  status: 'NOT_STARTED',
  ship_nos: ['H-156-C'],
  drawing_total: 2,
  drawing_registered: 0,
  drawing_unregistered: 2,
  manual_total: 1,
  manual_registered: 0,
  manual_unregistered: 1,
  line_total: 5,
  opened_by: null,
  opened_at: null,
  closed_by: null,
  closed_at: null,
};

const NOTE_WAREHOUSE_2 = {
  ...NOTE_CLOSED,
  session_id: '88888888-8888-4888-8888-888888888888',
  warehouse_id: 2,
  delivery_note_no: 'DN-156-W2',
  ship_nos: ['H-156-W2'],
};

const LINE_1 = {
  line_kind: 'PALLET_ITEM',
  line_id: 'aaaaaaaa-0000-4000-8000-000000000001',
  import_id: IMPORT_ID,
  source_row_no: 1,
  pallet_no: 'P-156-1',
  pallet_description: '托盘规格一',
  drawing_no: 'D-156-MULTI',
  item_name: '物资甲',
  unit: '件',
  listed_quantity: '5.0000',
  delivery_note_no: 'DN-156-A',
  actual_quantity: 'POISON-LINE-ACTUAL',
};
const LINE_2 = {
  ...LINE_1,
  line_id: 'aaaaaaaa-0000-4000-8000-000000000002',
  source_row_no: 2,
  pallet_no: 'P-156-2',
  pallet_description: '托盘规格二',
  item_name: '物资乙',
  unit: '套',
  listed_quantity: '8.0000',
};
const LINE_3 = {
  ...LINE_1,
  line_kind: 'POOL_LINE',
  line_id: 'aaaaaaaa-0000-4000-8000-000000000003',
  source_row_no: 3,
  pallet_no: null,
  pallet_description: '无托盘规格',
  unit: '件',
  listed_quantity: '2.0000',
};

const GROUP_DRAWING_REGISTERED = {
  group_kind: 'DRAWING',
  ship_no: 'H-156-A',
  drawing_no: 'D-156-MULTI',
  item_name: null,
  pallet_nos: ['P-156-1', 'P-156-2'],
  pallet_descriptions: ['托盘规格一', '托盘规格二', '无托盘规格'],
  item_names: ['物资甲', '物资乙'],
  line_count: 3,
  listed_quantity_total: '15.0000',
  registered: true,
  lines: [LINE_1, LINE_2, LINE_3],
  registration: {
    record_id: RECORD_DRAWING_ID,
    actual_quantity: '12.5000',
    actual_storage_location: 'A-01-02',
    recorded_by: 'receiver1',
    recorded_at: '2026-12-26T09:11:12',
    label_photos: [PHOTO_1, PHOTO_2],
    inventory_quantity_total: 'POISON-REGISTRATION-INVENTORY',
  },
  actual_quantity_total: 'POISON-OBJECT-ACTUAL',
};

const GROUP_DRAWING_UNREGISTERED = {
  group_kind: 'DRAWING',
  ship_no: 'H-156-A2',
  drawing_no: 'D-156-NOPALLET',
  item_name: null,
  pallet_nos: [],
  pallet_descriptions: ['无托规格'],
  item_names: ['无托物资', '同名物资'],
  line_count: 2,
  listed_quantity_total: '7.5000',
  registered: false,
  lines: [
    {
      ...LINE_3,
      line_id: 'aaaaaaaa-0000-4000-8000-000000000004',
      drawing_no: 'D-156-NOPALLET',
      item_name: '无托物资',
      listed_quantity: '3.5000',
    },
    {
      ...LINE_3,
      line_id: 'aaaaaaaa-0000-4000-8000-000000000005',
      drawing_no: 'D-156-NOPALLET',
      item_name: '同名物资',
      listed_quantity: '4.0000',
    },
  ],
};

const GROUP_MANUAL_REGISTERED = {
  group_kind: 'MANUAL',
  ship_no: 'H-156-A2',
  drawing_no: null,
  item_name: '无图号物资甲',
  pallet_nos: ['P-156-M'],
  pallet_descriptions: ['手工托盘'],
  item_names: ['无图号物资甲'],
  line_count: 1,
  listed_quantity_total: '4.0000',
  registered: true,
  lines: [
    {
      ...LINE_1,
      line_kind: 'POOL_LINE',
      line_id: 'aaaaaaaa-0000-4000-8000-000000000006',
      pallet_no: 'P-156-M',
      pallet_description: '手工托盘',
      drawing_no: '/',
      item_name: '无图号物资甲',
      unit: '件',
      listed_quantity: '4.0000',
    },
  ],
  registration: {
    record_id: RECORD_MANUAL_ID,
    actual_quantity: '4.0000',
    actual_storage_location: 'M-01',
    recorded_by: 'receiver2',
    recorded_at: '2026-12-26T09:22:33',
    label_photos: [],
  },
};

const DETAIL_OPEN = {
  session: NOTE_OPEN,
  groups: [GROUP_DRAWING_UNREGISTERED, GROUP_DRAWING_REGISTERED, GROUP_MANUAL_REGISTERED],
};

const DETAIL_OPEN_MOVED = {
  session: NOTE_OPEN,
  groups: DETAIL_OPEN.groups.map((group) => (
    group.group_kind === 'DRAWING' && group.registered
      ? {
        ...group,
        registration: { ...group.registration, actual_quantity: '13.0000' },
      }
      : group
  )),
};

const GROUP_CLOSED_REGISTERED = {
  ...GROUP_DRAWING_REGISTERED,
  ship_no: 'H-156-B',
  drawing_no: 'D-156-CLOSED',
  lines: GROUP_DRAWING_REGISTERED.lines.map((line) => ({
    ...line,
    drawing_no: 'D-156-CLOSED',
    delivery_note_no: 'DN-156-B',
  })),
  registration: {
    ...GROUP_DRAWING_REGISTERED.registration,
    label_photos: [PHOTO_1],
  },
};

const GROUP_CLOSED_MANUAL_UNREGISTERED = {
  ...GROUP_MANUAL_REGISTERED,
  ship_no: 'H-156-B2',
  item_name: '关闭单的无图号物资',
  registered: false,
  registration: undefined,
  lines: GROUP_MANUAL_REGISTERED.lines.map((line) => ({
    ...line,
    item_name: '关闭单的无图号物资',
    delivery_note_no: 'DN-156-B',
  })),
};

const DETAIL_CLOSED = {
  session: NOTE_CLOSED,
  groups: [GROUP_CLOSED_REGISTERED, GROUP_CLOSED_MANUAL_UNREGISTERED],
};

const DETAIL_CREATED = {
  session: {
    ...NOTE_NOT_STARTED,
    session_id: CREATED_SESSION_ID,
    status: 'OPEN',
    opened_by: 'manager1',
    opened_at: '2026-12-26T10:00:00',
  },
  groups: [
    {
      ...GROUP_DRAWING_REGISTERED,
      ship_no: 'H-156-C',
      drawing_no: 'D-156-C',
      registered: false,
      registration: undefined,
      lines: GROUP_DRAWING_REGISTERED.lines.map((line) => ({
        ...line,
        drawing_no: 'D-156-C',
        delivery_note_no: 'DN-156-C',
      })),
    },
    {
      ...GROUP_DRAWING_UNREGISTERED,
      ship_no: 'H-156-C',
      drawing_no: 'D-156-C2',
      lines: GROUP_DRAWING_UNREGISTERED.lines.map((line) => ({
        ...line,
        drawing_no: 'D-156-C2',
        delivery_note_no: 'DN-156-C',
      })),
    },
    {
      ...GROUP_MANUAL_REGISTERED,
      ship_no: 'H-156-C',
      item_name: 'C 单手工物资',
      registered: false,
      registration: undefined,
      lines: GROUP_MANUAL_REGISTERED.lines.map((line) => ({
        ...line,
        item_name: 'C 单手工物资',
        delivery_note_no: 'DN-156-C',
      })),
    },
  ],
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
  const card = root.querySelector(
    '[data-testid="prewarehouse-counting-group"][data-group-kind="DRAWING"][data-registered="true"]',
  );
  return within(card).getByTestId('prewarehouse-counting-registration');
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

test('F156 首屏只请求图号组进度：状态、两组 counts、行数与开始清点入口，无旧页签或旧接口', async () => {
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
    '图号组（已登记 / 未登记 / 共）',
    '无图号物资（已登记 / 未登记 / 共）',
    '物资行数',
    '操作',
  ]);

  const openRow = rowFor('DN-156-A');
  expect(openRow).toHaveTextContent('H-156-A、H-156-A2');
  expect(openRow).toHaveTextContent('登记中');
  expect(openRow).toHaveTextContent('1 / 1 / 2');
  expect(openRow).toHaveTextContent('1 / 0 / 1');
  expect(within(openRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  const closedRow = rowFor('DN-156-B');
  expect(closedRow).toHaveTextContent('已清点完毕');
  expect(closedRow).toHaveTextContent('1 / 0 / 1');
  expect(closedRow).toHaveTextContent('0 / 1 / 1');

  const notStartedRow = rowFor('DN-156-C');
  expect(notStartedRow).toHaveTextContent('未开始');
  expect(notStartedRow).toHaveTextContent('0 / 2 / 2');
  expect(notStartedRow).toHaveTextContent('0 / 1 / 1');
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
  expect(pageText).not.toMatch(/托盘（已登记|无托盘货池|行（已登记|实际在库|清单齐套/);
  expect(api.post).not.toHaveBeenCalled();
});

test('F156 NOT_STARTED 打开时先 POST sessions，再显示组详情并刷新为登记中；不调用登记或关闭', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-C')).getByRole('button', { name: '开始清点' }));
  await flush(14);

  expect(postCalls).toEqual([{
    path: SESSIONS_PATH,
    body: { warehouse_id: 1, delivery_note_no: 'DN-156-C' },
  }]);
  expect(noteGetCalls().length).toBeGreaterThanOrEqual(2);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-156-C',
  })).toBeInTheDocument();
  expect(detailField(dialog, '图号组（已登记 / 未登记 / 共）')).toHaveTextContent('0 / 2 / 2');
  expect(detailField(dialog, '无图号物资（已登记 / 未登记 / 共）')).toHaveTextContent('0 / 1 / 1');
  expect(detailField(dialog, '物资行数')).toHaveTextContent('5');
  expect(detailField(dialog, '开单人')).toHaveTextContent('manager1');
  expect(detailField(dialog, '结束人')).toHaveTextContent('—');
  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-groups'))
    .toHaveTextContent('未登记组（3）');
  expect(within(dialog).getAllByTestId('prewarehouse-counting-registration-state')
    .every((node) => node.textContent === '未登记')).toBe(true);
  expect(within(dialog).getAllByTestId('prewarehouse-label-photos-empty').length).toBeGreaterThan(0);
  expect(within(dialog).queryByTestId('prewarehouse-counting-registration')).toBeNull();
  expect(within(rowFor('DN-156-C')).getByRole('button', { name: '查看详情' })).toBeInTheDocument();
  expect(rowFor('DN-156-C')).toHaveTextContent('登记中');
  const sessionCalls = sessionGetCalls();
  expect(sessionCalls).toHaveLength(1);
  expect(urlParts(sessionCalls[0].path).pathname).toBe(`${SESSIONS_PATH}/${CREATED_SESSION_ID}`);
  expect(api.post.mock.calls.every(([path]) => path === SESSIONS_PATH)).toBe(true);
  expect(postCalls.some(({ path }) => /registrations|close|label-photos/.test(path))).toBe(false);
});

test('F156 打开未开始送货单失败时本地提示可重试，成功前不伪造空组', async () => {
  server.postFailures = 1;
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-C')).getByRole('button', { name: '开始清点' }));
  await flush(10);

  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('alert')).toHaveTextContent('无法打开清点详情 → 请检查权限或网络后重试。');
  expect(within(dialog).queryByTestId('prewarehouse-counting-group')).toBeNull();
  expect(sessionGetCalls()).toHaveLength(0);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await flush(14);
  dialog = screen.getByRole('dialog');
  expect(postCalls).toHaveLength(2);
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-groups'))
    .toHaveTextContent('D-156-C');
});

test('F156 会话详情按 groups 展示图号组/无图号组、多托、清单合计和组级登记，不展示逐行实收', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);

  expect(api.post).not.toHaveBeenCalled();
  expect(sessionGetCalls()).toHaveLength(1);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-156-A',
  })).toBeInTheDocument();
  expect(detailField(dialog, '图号组（已登记 / 未登记 / 共）')).toHaveTextContent('1 / 1 / 2');
  expect(detailField(dialog, '无图号物资（已登记 / 未登记 / 共）')).toHaveTextContent('1 / 0 / 1');
  expect(detailField(dialog, '物资行数')).toHaveTextContent('6');
  expect(detailField(dialog, '开单人')).toHaveTextContent('manager1');
  expect(detailField(dialog, '开单时间').querySelector('.prewarehouse-detail-value'))
    .toHaveTextContent(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  expect(detailField(dialog, '结束人')).toHaveTextContent('—');

  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-groups'))
    .toHaveTextContent('未登记组（1）');
  expect(within(dialog).getByTestId('prewarehouse-counting-registered-groups'))
    .toHaveTextContent('已登记组（2）');

  const drawingCard = dialog.querySelector(
    '[data-testid="prewarehouse-counting-group"][data-group-kind="DRAWING"][data-registered="true"]',
  );
  expect(drawingCard).not.toBeNull();
  expect(within(drawingCard).getByText('图号组')).toBeInTheDocument();
  expect(within(drawingCard).getAllByText('D-156-MULTI').length).toBeGreaterThan(0);
  expect(within(drawingCard).getByTestId('prewarehouse-counting-registration-state'))
    .toHaveTextContent('已登记');
  expect(drawingCard).toHaveTextContent('H-156-A');
  expect(drawingCard).toHaveTextContent('P-156-1、P-156-2');
  expect(drawingCard).toHaveTextContent('物资甲、物资乙');
  expect(drawingCard).toHaveTextContent('物资行数：3');
  expect(drawingCard).toHaveTextContent('清单合计：15');

  const registration = within(drawingCard).getByTestId('prewarehouse-counting-registration');
  expect(registration).toHaveTextContent('实收总数12.5');
  expect(registration).toHaveTextContent('实际库位A-01-02');
  expect(registration).toHaveTextContent('登记人receiver1');
  expect(registration).toHaveTextContent('登记时间2026-12-26 09:11:12');
  expect(within(drawingCard).getAllByTestId('prewarehouse-label-photo-item')
    .map((node) => node.textContent)).toEqual([
    expect.stringContaining('吊牌-1.png'),
    expect.stringContaining('吊牌-2.jpg'),
  ]);
  expect(within(drawingCard).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' }))
    .toBeInTheDocument();
  expect(within(drawingCard).getByRole('button', { name: '查看吊牌原图 吊牌-2.jpg' }))
    .toBeInTheDocument();

  const lineTable = within(drawingCard).getByTestId('prewarehouse-counting-group-lines');
  expect(within(lineTable).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '图号', '物资名称', '托盘号', '托盘描述', '单位', '清单数量',
  ]);
  expect(within(lineTable).getAllByRole('row')).toHaveLength(4);
  expect(within(lineTable).queryByText('实收数量')).toBeNull();
  expect(lineTable).not.toHaveTextContent('POISON-LINE-ACTUAL');

  const unregisteredCard = dialog.querySelector(
    '[data-testid="prewarehouse-counting-group"][data-group-kind="DRAWING"][data-registered="false"]',
  );
  expect(within(unregisteredCard).getAllByText('D-156-NOPALLET').length).toBeGreaterThan(0);
  expect(within(unregisteredCard).getByTestId('prewarehouse-counting-registration-state'))
    .toHaveTextContent('未登记');
  expect(unregisteredCard).toHaveTextContent('托盘号：无托盘号');
  expect(unregisteredCard).toHaveTextContent('物资名称：无托物资、同名物资');
  expect(unregisteredCard).toHaveTextContent('物资行数：2');
  expect(unregisteredCard).toHaveTextContent('清单合计：7.5');
  expect(within(unregisteredCard).queryByTestId('prewarehouse-counting-registration')).toBeNull();
  expect(within(unregisteredCard).getByTestId('prewarehouse-label-photos-empty'))
    .toHaveTextContent('无吊牌照片');

  const manualCard = dialog.querySelector(
    '[data-testid="prewarehouse-counting-group"][data-group-kind="MANUAL"][data-registered="true"]',
  );
  expect(within(manualCard).getByText('无图号物资')).toBeInTheDocument();
  expect(within(manualCard).getAllByText('无图号物资甲').length).toBeGreaterThan(0);
  expect(manualCard).toHaveTextContent('托盘号：P-156-M');
  expect(manualCard).toHaveTextContent('清单合计：4');
  expect(within(manualCard).getByTestId('prewarehouse-counting-registration'))
    .toHaveTextContent('实收总数4');
  expect(within(manualCard).getByTestId('prewarehouse-label-photos-empty'))
    .toHaveTextContent('无吊牌照片');

  const text = dialog.textContent;
  expect(text).not.toMatch(/POISON|undefined|null|NaN|二维码|解析/);
  expect(text).not.toMatch(/托盘（已登记|无托盘货池|行（已登记/);
  expect(within(dialog).getAllByTestId('prewarehouse-counting-group-lines')
    .some((table) => table.textContent.includes('实收数量'))).toBe(false);
});

test('F156 关闭后的图号组详情仍可鉴权查看吊牌原图：Blob URL、关闭 revoke、无公开图片地址', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-B')).getByRole('button', { name: '查看详情' }));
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

test('F156 原图 403/404/网络失败均为本地可读提示且不露原文，重试成功', async () => {
  const outcomes = [403, 404, new Error('token=raw-secret stack-secret'), 'ok'];
  server.photoHandler = async () => {
    const outcome = outcomes.shift();
    if (outcome instanceof Error) throw outcome;
    if (outcome === 'ok') return okBlob(new Blob(['photo-bytes'], { type: 'image/png' }));
    return { ok: false, status: outcome };
  };
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-B')).getByRole('button', { name: '查看详情' }));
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

test('F156 原图加载中关闭或切换详情时阻断迟到响应，不创建 Blob URL', async () => {
  const pending = deferred();
  server.photoHandler = () => pending.promise;
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-B')).getByRole('button', { name: '查看详情' }));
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
  fireEvent.click(within(rowFor('DN-156-C')).getByRole('button', { name: '开始清点' }));
  await flush(10);
  expect(screen.queryByRole('heading', { name: '吊牌原图 · 吊牌-1.png' })).toBeNull();
  secondPending.resolve(okBlob(new Blob(['late-detail-bytes'], { type: 'image/png' })));
  await flush(10);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: '送货单清点详情 · DN-156-C' })).toBeInTheDocument();
});

test('F156 自动轮询按上一轮完成再排下一轮，更新列表并刷新打开的登记中详情', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  expect(noteGetCalls()).toHaveLength(1);
  expect(sessionGetCalls()).toHaveLength(1);
  expect(registeredDrawingRegistration(screen.getByRole('dialog'))).toHaveTextContent('12.5');

  server.notes = server.notes.map((note) => (
    note.delivery_note_no === 'DN-156-A'
      ? { ...note, drawing_registered: 2, drawing_unregistered: 0 }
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
  expect(rowFor('DN-156-A')).toHaveTextContent('2 / 0 / 2');
  expect(registeredDrawingRegistration(screen.getByRole('dialog'))).toHaveTextContent('13');

  server.override = null;
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(3);
});

test('F156 轮询失败保留上次成功列表并可重试，全部关闭后停止自动刷新，手动刷新仍可用', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  expect(noteGetCalls()).toHaveLength(1);

  server.notesFailures = 1;
  await advance(5000);
  expect(rowFor('DN-156-A')).toHaveTextContent('1 / 1 / 2');
  expect(screen.getByRole('alert')).toHaveTextContent('刷新失败，已保留上次成功数据 → 可点击「重试」。');
  expect(screen.queryByTestId('prewarehouse-counting-progress-empty')).toBeNull();

  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
  await flush(12);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(rowFor('DN-156-A')).toHaveTextContent('1 / 1 / 2');
  const beforeAllClosed = noteGetCalls().length;

  server.notes = server.notes.map((note) => ({
    ...note,
    status: 'CLOSED',
    closed_by: 'manager2',
    closed_at: '2026-12-26T09:30:00',
  }));
  await advance(5000);
  expect(noteGetCalls().length).toBe(beforeAllClosed + 1);
  expect(rowFor('DN-156-A')).toHaveTextContent('已清点完毕');
  expect(screen.getByTestId('prewarehouse-counting-refresh-status'))
    .toHaveTextContent('送货单均已清点完毕，自动刷新已停止');
  const afterClosed = noteGetCalls().length;
  await advance(15000);
  expect(noteGetCalls().length).toBe(afterClosed);

  fireEvent.click(screen.getByRole('button', { name: '刷新', exact: true }));
  await flush(10);
  expect(noteGetCalls().length).toBe(afterClosed + 1);
});

test('F156 页面隐藏暂停定时器并隔离迟到响应，恢复可见后立即刷新；关闭详情后迟到结果不覆盖', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  const pending = deferred();
  server.notes = server.notes.map((note) => (
    note.delivery_note_no === 'DN-156-A'
      ? { ...note, drawing_registered: 2, drawing_unregistered: 0 }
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
  expect(rowFor('DN-156-A')).toHaveTextContent('1 / 1 / 2');
  await advance(15000);
  expect(noteGetCalls()).toHaveLength(2);

  server.override = null;
  setVisibility('visible');
  await flush(14);
  expect(noteGetCalls()).toHaveLength(3);
  expect(rowFor('DN-156-A')).toHaveTextContent('2 / 0 / 2');

  const detailPending = deferred();
  server.override = (path) => {
    if (urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}`) {
      return detailPending.promise;
    }
    return null;
  };
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(4);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await flush();
  detailPending.resolve(okJson(DETAIL_OPEN_MOVED));
  await flush(12);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('F156 切仓按 warehouseId 重挂载：清空旧行/旧详情并只请求新仓；重试失败保留旧详情', async () => {
  vi.useFakeTimers();
  const view = renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  expect(screen.getByRole('dialog')).toBeInTheDocument();

  warehouseState.warehouseId = 2;
  server.notesByWarehouse = { 2: [NOTE_WAREHOUSE_2] };
  view.rerender(routerTree());
  await flush(12);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('DN-156-A')).toBeNull();
  expect(rowFor('DN-156-W2')).toHaveTextContent('已清点完毕');
  const lastNotesCall = noteGetCalls().at(-1);
  expect(urlParts(lastNotesCall.path).searchParams.get('warehouse_id')).toBe('2');

  warehouseState.warehouseId = 1;
  view.rerender(routerTree());
  await flush(12);
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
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

test('F156 英文界面切换状态/分组/照片提示，不再出现旧齐套文案或二维码解析入口', async () => {
  await i18n.changeLanguage('en');
  renderPage();
  await flush();
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    'Delivery note',
    'Ship numbers',
    'Status',
    'Drawing groups (registered / unregistered / total)',
    'No-drawing items (registered / unregistered / total)',
    'Source lines',
    'Action',
  ]);
  expect(rowFor('DN-156-A')).toHaveTextContent('Counting');
  expect(rowFor('DN-156-B')).toHaveTextContent('Counting complete');
  expect(within(rowFor('DN-156-C')).getByRole('button', { name: 'Start counting' })).toBeInTheDocument();
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: 'View details' }));
  await flush(12);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getAllByText('Drawing group').length).toBeGreaterThan(0);
  expect(within(dialog).getAllByText(/No pallet number/).length).toBeGreaterThan(0);
  expect(within(dialog).getAllByText('No label photos').length).toBeGreaterThan(0);
  expect(within(dialog).getByRole('button', { name: 'View label original 吊牌-1.png' }))
    .toBeInTheDocument();
  expect(dialog.textContent).not.toMatch(/清单齐套|二维码|QR code|decode/i);
});


test('F156 首屏送货单加载中显示加载态，不提前显示空列表；成功后进入列表', async () => {
  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === NOTES_PATH ? pending.promise : null
  );
  renderPage();
  await flush(3);
  expect(screen.getAllByText('正在加载送货单进度…').length).toBeGreaterThan(0);
  expect(screen.queryByTestId('prewarehouse-counting-progress-empty')).toBeNull();
  expect(screen.queryByText('DN-156-A')).toBeNull();

  pending.resolve(okJson({ warehouse_id: 1, delivery_notes: server.notes, total: 3 }));
  await flush(12);
  expect(rowFor('DN-156-A')).toBeInTheDocument();
  expect(screen.queryAllByText('正在加载送货单进度…')).toHaveLength(0);
});

test('F156 首屏加载失败显示本地错误和重试，重试成功后恢复列表', async () => {
  server.notesFailures = 1;
  renderPage();
  await flush(10);
  expect(screen.getByRole('alert')).toHaveTextContent(
    '送货单进度加载失败 → 请点击「重试」再试。',
  );
  expect(screen.queryByText('DN-156-A')).toBeNull();
  expect(noteGetCalls()).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await flush(12);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(rowFor('DN-156-A')).toBeInTheDocument();
  expect(noteGetCalls()).toHaveLength(2);
});

test('F156 空仓显示空态和前往前置仓到货动作，自动轮询停止且没有 POST', async () => {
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

test('F156 手动刷新在空闲时可立即重新 GET delivery-notes', async () => {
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

test('F156 CLOSED 详情不随列表轮询自动 GET 详情，画面保持已加载结果', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-156-B')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  expect(sessionGetCalls()).toHaveLength(1);
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('12.5');

  server.sessions[CLOSED_SESSION_ID] = {
    ...DETAIL_CLOSED,
    groups: DETAIL_CLOSED.groups.map((group) => (
      group.registered
        ? { ...group, registration: { ...group.registration, actual_quantity: '99.0000' } }
        : group
    )),
  };
  await advance(5000);
  expect(noteGetCalls()).toHaveLength(2);
  expect(sessionGetCalls()).toHaveLength(1);
  expect(dialog).not.toHaveTextContent('99');
  expect(dialog).toHaveTextContent('12.5');
});

test('F156 隐藏中断详情请求，恢复可见后自动续取并用同一会话填充详情', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  const pending = deferred();
  server.override = (path) => (
    urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}` ? pending.promise : null
  );
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(4);
  expect(screen.getByRole('dialog')).toHaveTextContent('正在加载清点详情…');
  setVisibility('hidden');
  await flush();
  pending.resolve(okJson(DETAIL_OPEN));
  await flush(12);
  expect(screen.getByRole('dialog')).not.toHaveTextContent('D-156-MULTI');

  server.override = null;
  setVisibility('visible');
  await flush(30);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getAllByTestId('prewarehouse-counting-group')).toHaveLength(3);
  expect(dialog).toHaveTextContent('D-156-MULTI');
  expect(dialog).toHaveTextContent('12.5');
});

test('F156 吊牌元数据展示不提前发原图请求；只有点击按钮才 GET 受保护原字节', async () => {
  renderPage();
  await flush();
  expect(photoGetCalls()).toHaveLength(0);
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-1.png' })).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: '查看吊牌原图 吊牌-2.jpg' })).toBeInTheDocument();
  expect(photoGetCalls()).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test('F156 切仓时旧仓慢速首屏响应不覆盖新仓进展', async () => {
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
  expect(rowFor('DN-156-W2')).toBeInTheDocument();
  pending.resolve(okJson({ warehouse_id: 1, delivery_notes: server.notes, total: 3 }));
  await flush(12);
  expect(rowFor('DN-156-W2')).toBeInTheDocument();
  expect(screen.queryByText('DN-156-A')).toBeNull();
});

test('F156 NOT_STARTED 加载中重复点击只发一次 POST，完成后仍显示详情', async () => {
  renderPage();
  await flush();
  const pending = deferred();
  server.postHandler = () => pending.promise;
  const button = within(rowFor('DN-156-C')).getByRole('button', { name: '开始清点' });
  fireEvent.click(button);
  await flush(3);
  fireEvent.click(button);
  await flush(3);
  expect(postCalls).toHaveLength(1);
  expect(screen.getByRole('dialog')).toHaveTextContent('正在加载清点详情…');

  server.sessions[CREATED_SESSION_ID] = DETAIL_CREATED;
  server.notes = server.notes.map((note) => (
    note.delivery_note_no === 'DN-156-C' ? DETAIL_CREATED.session : note
  ));
  pending.resolve(okJson(DETAIL_CREATED, 201));
  await flush(16);
  expect(screen.getByRole('dialog')).toHaveTextContent(`送货单清点详情 · DN-156-C`);
  expect(rowFor('DN-156-C')).toHaveTextContent('登记中');
});

test('F156 详情 GET 首次失败显示可读错误与重试，重试后显示真实 groups', async () => {
  renderPage();
  await flush();
  server.sessionFailures[OPEN_SESSION_ID] = 1;
  fireEvent.click(within(rowFor('DN-156-A')).getByRole('button', { name: '查看详情' }));
  await flush(12);
  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('送货单清点详情加载失败 → 请点击「重试」再试。');
  expect(within(dialog).queryByTestId('prewarehouse-counting-group')).toBeNull();
  expect(sessionGetCalls()).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await flush(14);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(within(dialog).getAllByTestId('prewarehouse-counting-group')).toHaveLength(3);
  expect(dialog).toHaveTextContent('D-156-MULTI');
  expect(sessionGetCalls()).toHaveLength(2);
});

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { useEffect } from 'react';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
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

const authState = vi.hoisted(() => ({ user: { role: 'ADMIN' } }));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseCounting from '../pages/ShipyardPrewarehouseCounting.jsx';

const ROUTE = '/shipyard-prewarehouse/counting';
const NOTES_PATH = '/shipyard/prewarehouse/counting/delivery-notes';
const SESSIONS_PATH = '/shipyard/prewarehouse/counting/sessions';
const CHECKLISTS_PATH = '/shipyard/prewarehouse/counting/checklists';
const OPEN_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const CLOSED_SESSION_ID = '22222222-2222-4222-8222-222222222222';
const POOL_OBJECT_ID = '33333333-3333-4333-8333-333333333333';
const PALLET_OBJECT_ID = '44444444-4444-4444-8444-444444444444';
const IMPORT_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const IMPORT_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const NOTE_OPEN = {
  session_id: OPEN_SESSION_ID,
  warehouse_id: 1,
  delivery_note_no: 'DN-150-A',
  status: 'OPEN',
  ship_nos: ['H-150-A', 'H-150-A2'],
  pallet_total: 2,
  pallet_registered: 1,
  pallet_unregistered: 1,
  pool_total: 2,
  pool_registered: 1,
  pool_unregistered: 1,
  line_total: 5,
  line_registered: 3,
  line_unregistered: 2,
  opened_by: 'manager1',
  opened_at: '2026-12-25T08:00:00',
  closed_by: null,
  closed_at: null,
  inventory_quantity_total: 'POISON-OPEN-INVENTORY',
};

const NOTE_CLOSED = {
  session_id: CLOSED_SESSION_ID,
  warehouse_id: 1,
  delivery_note_no: 'DN-150-B',
  status: 'CLOSED',
  ship_nos: ['H-150-B'],
  pallet_total: 1,
  pallet_registered: 0,
  pallet_unregistered: 1,
  pool_total: 1,
  pool_registered: 0,
  pool_unregistered: 1,
  line_total: 3,
  line_registered: 1,
  line_unregistered: 2,
  opened_by: 'manager1',
  opened_at: '2026-12-25T08:10:00',
  closed_by: 'manager2',
  closed_at: '2026-12-25T08:30:00',
  actual_quantity_total: 'POISON-CLOSED-ACTUAL',
};

const NOTE_NOT_STARTED = {
  session_id: null,
  warehouse_id: 1,
  delivery_note_no: 'DN-150-C',
  status: 'NOT_STARTED',
  ship_nos: ['H-150-C'],
  pallet_total: 1,
  pallet_registered: 0,
  pallet_unregistered: 1,
  pool_total: 1,
  pool_registered: 0,
  pool_unregistered: 1,
  line_total: 2,
  line_registered: 0,
  line_unregistered: 2,
  opened_by: null,
  opened_at: null,
  closed_by: null,
  closed_at: null,
};

const NOTE_WAREHOUSE_2 = {
  ...NOTE_NOT_STARTED,
  warehouse_id: 2,
  delivery_note_no: 'DN-150-W2',
  status: 'CLOSED',
  ship_nos: ['H-150-W2'],
  pallet_total: 1,
  pallet_unregistered: 1,
  pool_total: 0,
  pool_unregistered: 0,
  line_total: 1,
  line_unregistered: 1,
  closed_by: 'manager2',
  closed_at: '2026-12-25T11:00:00',
};

const OBJECT_POOL_UNREGISTERED = {
  object_type: 'POOL',
  object_id: POOL_OBJECT_ID,
  ship_no: 'H-150-A2',
  pallet_no: null,
  pallet_description: null,
  item_name: '池物资',
  specification: '池规格',
  item_count: 1,
  listed_quantity_total: '7.5000',
  registered: false,
  lines: [
    {
      line_kind: 'POOL_LINE',
      line_id: 'aaaaaaaa-0000-4000-8000-000000000001',
      drawing_no: 'D-POOL-1',
      item_name: '池物资明细',
      unit: '件',
      listed_quantity: '7.5000',
      actual_quantity: 'POISON-LINE-ACTUAL',
    },
  ],
  inventory_quantity_total: 'POISON-OBJECT-INVENTORY',
};

const OBJECT_PALLET_REGISTERED = {
  object_type: 'PALLET_GROUP',
  object_id: PALLET_OBJECT_ID,
  ship_no: 'H-150-A',
  pallet_no: 'P-150-1',
  pallet_description: '托盘规格',
  item_name: null,
  specification: null,
  item_count: 2,
  listed_quantity_total: '9.0000',
  registered: true,
  lines: [
    {
      line_kind: 'PALLET_ITEM',
      line_id: 'aaaaaaaa-0000-4000-8000-000000000002',
      drawing_no: 'D-PAL-1',
      item_name: '托盘物资一',
      unit: '件',
      listed_quantity: '4.0000',
    },
    {
      line_kind: 'PALLET_ITEM',
      line_id: 'aaaaaaaa-0000-4000-8000-000000000003',
      drawing_no: null,
      item_name: '托盘物资二',
      unit: '套',
      listed_quantity: '5.0000',
    },
  ],
  registration: {
    record_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa9999',
    actual_storage_location: 'A-01-02',
    recorded_by: 'receiver1',
    recorded_at: '2026-12-25T09:11:12',
    lines: [
      { line_id: 'aaaaaaaa-0000-4000-8000-000000000002', actual_quantity: '4.0000' },
      { line_id: 'aaaaaaaa-0000-4000-8000-000000000003', actual_quantity: '4.5000' },
    ],
    inventory_quantity_total: 'POISON-REGISTRATION-INVENTORY',
  },
  actual_quantity_total: 'POISON-OBJECT-ACTUAL',
};

const OBJECT_POOL_REGISTERED_LATER = {
  ...OBJECT_POOL_UNREGISTERED,
  registered: true,
  registration: {
    record_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    actual_storage_location: 'B-02-03',
    recorded_by: 'receiver2',
    recorded_at: '2026-12-25T09:22:33',
    lines: [
      {
        line_id: 'aaaaaaaa-0000-4000-8000-000000000001',
        actual_quantity: '7.5000',
      },
    ],
  },
};

const DETAIL_OPEN = {
  session: NOTE_OPEN,
  objects: [OBJECT_POOL_UNREGISTERED, OBJECT_PALLET_REGISTERED],
  inventory_quantity_total: 'POISON-SESSION-INVENTORY',
};

const DETAIL_OPEN_MOVED = {
  session: {
    ...NOTE_OPEN,
    pool_registered: 2,
    pool_unregistered: 0,
    line_registered: 4,
    line_unregistered: 1,
  },
  objects: [OBJECT_PALLET_REGISTERED, OBJECT_POOL_REGISTERED_LATER],
};

const DETAIL_CLOSED = {
  session: NOTE_CLOSED,
  objects: [],
};

const CHECKLIST_A = {
  import_id: IMPORT_A_ID,
  warehouse_id: 1,
  source_file_name: '150-清点A.xlsx',
  source_sheet_name: '交货明细',
  line_total: 4,
  pending_line_count: 1,
  normal_line_count: 1,
  shortage_line_count: 1,
  over_line_count: 1,
  listed_quantity_total: '18.0000',
  actual_quantity_total: '15.0000',
  imported_at: '2026-12-25T10:00:00',
  inventory_quantity_total: 'POISON-CHECKLIST-INVENTORY',
};

const CHECKLIST_B = {
  ...CHECKLIST_A,
  import_id: IMPORT_B_ID,
  source_file_name: '150-清点B.xlsx',
  source_sheet_name: 'B-工作表',
  imported_at: '2026-12-25T09:00:00',
  listed_quantity_total: '3.5000',
  actual_quantity_total: '0',
};

const CHECKLIST_LINES = [
  {
    line_kind: 'PALLET_ITEM',
    line_id: 'cccccccc-0000-4000-8000-000000000001',
    delivery_note_no: 'DN-150-A',
    ship_no: 'H-150-A',
    pallet_no: 'P-150-1',
    item_name: '托盘物资一',
    specification: '托盘规格',
    drawing_no: 'D-PEND',
    listed_quantity: '4.0000',
    actual_quantity: null,
    session_status: 'OPEN',
    registered: true,
    outcome: 'PENDING',
  },
  {
    line_kind: 'PALLET_ITEM',
    line_id: 'cccccccc-0000-4000-8000-000000000002',
    delivery_note_no: 'DN-150-B',
    ship_no: 'H-150-B',
    pallet_no: 'P-150-2',
    item_name: '超收托盘物资',
    specification: '超收规格',
    drawing_no: 'D-OVER',
    listed_quantity: '5.0000',
    actual_quantity: '6.0000',
    session_status: 'CLOSED',
    registered: true,
    outcome: 'OVER',
  },
  {
    line_kind: 'PALLET_ITEM',
    line_id: 'cccccccc-0000-4000-8000-000000000003',
    delivery_note_no: 'DN-150-D',
    ship_no: 'H-150-D',
    pallet_no: 'P-150-3',
    item_name: '正常托盘物资',
    specification: '正常规格',
    drawing_no: 'D-NORMAL',
    listed_quantity: '2.5000',
    actual_quantity: '2.5000',
    session_status: 'CLOSED',
    registered: true,
    outcome: 'NORMAL',
  },
  {
    line_kind: 'POOL_LINE',
    line_id: 'cccccccc-0000-4000-8000-000000000004',
    delivery_note_no: 'DN-150-B',
    ship_no: 'H-150-B',
    pallet_no: null,
    item_name: '缺件池物资',
    specification: '缺件池规格',
    drawing_no: 'D-SHORT',
    listed_quantity: '3.0000',
    actual_quantity: '0.0000',
    session_status: 'CLOSED',
    registered: false,
    outcome: 'SHORTAGE',
  },
];

const DETAIL_CHECKLIST_A = {
  checklist: CHECKLIST_A,
  lines: CHECKLIST_LINES,
  inventory_quantity_total: 'POISON-CHECKLIST-DETAIL-INVENTORY',
};

let currentLocation;
let navigatorRef;
let server;
let visibilityValue;

function RouterProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    currentLocation = location;
    navigatorRef = navigate;
  }, [location, navigate]);
  return null;
}

function routerTree(initialEntry = ROUTE) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <RouterProbe />
      <Routes>
        <Route
          path="/shipyard-prewarehouse/counting"
          element={<ShipyardPrewarehouseCounting />}
        />
        <Route path="/shipyard-prewarehouse" element={<h1>前置仓到货</h1>} />
      </Routes>
    </MemoryRouter>
  );
}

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

function urlParts(path) {
  return new URL(path, 'http://localhost');
}

function queryParams(path) {
  return urlParts(path).searchParams;
}

function notesCalls() {
  return server.calls.filter((path) => urlParts(path).pathname === NOTES_PATH);
}

function sessionCalls() {
  return server.calls.filter(
    (path) => urlParts(path).pathname.startsWith(`${SESSIONS_PATH}/`),
  );
}

function checklistCalls() {
  return server.calls.filter((path) => urlParts(path).pathname === CHECKLISTS_PATH);
}

function checklistDetailCalls() {
  return server.calls.filter(
    (path) => urlParts(path).pathname.startsWith(`${CHECKLISTS_PATH}/`),
  );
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

function takeFailure(name) {
  const remaining = server.failures[name] || 0;
  if (remaining <= 0) return false;
  server.failures[name] = remaining - 1;
  return true;
}

function notesForWarehouse(warehouseId) {
  if (server.notesByWarehouse && Object.hasOwn(server.notesByWarehouse, warehouseId)) {
    return server.notesByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.notes : [];
}

function checklistsForWarehouse(warehouseId) {
  if (
    server.checklistsByWarehouse
    && Object.hasOwn(server.checklistsByWarehouse, warehouseId)
  ) {
    return server.checklistsByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.checklists : [];
}

function handleDefaultGet(path) {
  const url = urlParts(path);
  const pathname = url.pathname;

  if (pathname === NOTES_PATH) {
    if (takeFailure('notes')) return errorJson({ error: 'temporary_failure' });
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const notes = notesForWarehouse(warehouseId);
    return okJson({
      warehouse_id: Number(warehouseId),
      delivery_notes: notes,
      total: notes.length,
    });
  }

  if (pathname.startsWith(`${SESSIONS_PATH}/`)) {
    const sessionId = decodeURIComponent(pathname.slice(SESSIONS_PATH.length + 1));
    if ((server.sessionFailures[sessionId] || 0) > 0) {
      server.sessionFailures[sessionId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.sessions[sessionId];
    if (!detail) return errorJson({ error: 'prewarehouse_session_not_found' }, 404);
    return okJson(detail);
  }

  if (pathname === CHECKLISTS_PATH) {
    if (takeFailure('checklists')) return errorJson({ error: 'temporary_failure' });
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const checklists = checklistsForWarehouse(warehouseId);
    return okJson({
      warehouse_id: Number(warehouseId),
      checklists: checklists.slice(offset, offset + limit),
      total: server.checklistTotalOverride ?? checklists.length,
      limit,
      offset,
    });
  }

  if (pathname.startsWith(`${CHECKLISTS_PATH}/`)) {
    const importId = decodeURIComponent(pathname.slice(CHECKLISTS_PATH.length + 1));
    if ((server.checklistDetailFailures[importId] || 0) > 0) {
      server.checklistDetailFailures[importId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.checklistsDetails[importId];
    if (!detail) return errorJson({ error: 'prewarehouse_checklist_not_found' }, 404);
    return okJson(detail);
  }

  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    notes: [NOTE_OPEN, NOTE_CLOSED, NOTE_NOT_STARTED],
    notesByWarehouse: null,
    sessions: {
      [OPEN_SESSION_ID]: DETAIL_OPEN,
      [CLOSED_SESSION_ID]: DETAIL_CLOSED,
    },
    checklists: [CHECKLIST_A, CHECKLIST_B],
    checklistsByWarehouse: null,
    checklistTotalOverride: null,
    checklistsDetails: {
      [IMPORT_A_ID]: DETAIL_CHECKLIST_A,
      [IMPORT_B_ID]: { checklist: CHECKLIST_B, lines: [] },
    },
    failures: {},
    sessionFailures: {},
    checklistDetailFailures: {},
    override: null,
    calls: [],
  };
  api.get.mockImplementation((path) => {
    server.calls.push(path);
    const url = urlParts(path);
    if (server.override) {
      const result = server.override(path, url);
      if (result !== undefined && result !== null) return result;
    }
    return handleDefaultGet(path);
  });
}

function makeChecklists(count = 52) {
  return Array.from({ length: count }, (_, index) => ({
    ...CHECKLIST_A,
    import_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    source_file_name: `150-分页清单-${index}.xlsx`,
    source_sheet_name: `工作表-${index}`,
    line_total: index + 1,
    pending_line_count: index,
    normal_line_count: 0,
    shortage_line_count: 0,
    over_line_count: 0,
    listed_quantity_total: `${index + 1}.0000`,
    actual_quantity_total: '0',
  }));
}

function renderPage(initialEntry = ROUTE) {
  return render(routerTree(initialEntry));
}

async function flush(turns = 6) {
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
  return screen.getByText(text).closest('tr');
}

function field(root, label) {
  const labelNode = within(root).getByText(label);
  return labelNode.closest('.prewarehouse-detail-field');
}

function setVisibility(next) {
  visibilityValue = next;
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

function expectNoWrites() {
  for (const method of ['post', 'postForm', 'put', 'patch', 'delete']) {
    expect(api[method]).not.toHaveBeenCalled();
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'ADMIN' };
  currentLocation = null;
  navigatorRef = null;
  visibilityValue = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityValue,
  });
  resetServer();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('首屏仅 GET 送货单进度，展示后端 counts、状态、显著说明与只读入口', async () => {
  renderPage();
  await flush();

  expect(server.calls).toEqual([`${NOTES_PATH}?warehouse_id=1`]);
  expect(screen.getByRole('heading', { name: '前置仓清点' })).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-counting-disclaimer')).toHaveTextContent(
    '清点只反映本次到货；本次未登记不代表清单最终结论。',
  );
  expect(screen.getByRole('tab', { name: '送货单进度' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  expect(screen.getByRole('tab', { name: '清单齐套' })).toHaveAttribute(
    'aria-selected',
    'false',
  );
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '送货单号',
    '船号',
    '状态',
    '托盘（已登记 / 未登记 / 共）',
    '无托盘货池（已登记 / 未登记 / 共）',
    '行（已登记 / 未登记 / 共）',
    '操作',
  ]);

  const openRow = rowFor('DN-150-A');
  expect(openRow).toHaveTextContent('H-150-A、H-150-A2');
  expect(openRow).toHaveTextContent('登记中');
  expect(openRow).toHaveTextContent('1 / 1 / 2');
  expect(openRow).toHaveTextContent('3 / 2 / 5');
  expect(within(openRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  const closedRow = rowFor('DN-150-B');
  expect(closedRow).toHaveTextContent('已结束');
  expect(closedRow).toHaveTextContent('0 / 1 / 1');
  expect(closedRow).toHaveTextContent('1 / 2 / 3');
  expect(within(closedRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  const notStartedRow = rowFor('DN-150-C');
  expect(notStartedRow).toHaveTextContent('未开始');
  expect(notStartedRow).toHaveTextContent('尚未开始，需在小程序开单登记');
  expect(notStartedRow).toHaveTextContent('0 / 1 / 1');
  expect(notStartedRow).toHaveTextContent('0 / 2 / 2');
  expect(within(notStartedRow).queryByRole('button', { name: '查看详情' })).toBeNull();

  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '自动刷新中：每 5 秒',
  );
  expect(screen.getByTestId('prewarehouse-counting-last-updated')).toHaveTextContent(
    /^最近更新：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
  );
  const pageText = screen.getByTestId('prewarehouse-counting-page').textContent;
  expect(pageText).not.toMatch(/POISON|undefined|null|NaN/);
  expect(pageText).not.toMatch(/库存数量|累计出库|实际在库|差异/);
  expectNoWrites();
});

test('NOT_STARTED 行不请求不存在的详情，点行只保留提示', async () => {
  renderPage();
  await flush();
  const notStartedRow = rowFor('DN-150-C');
  fireEvent.click(notStartedRow);
  await flush();

  expect(sessionCalls()).toHaveLength(0);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(notStartedRow).toHaveTextContent('尚未开始，需在小程序开单登记');
});

test('OPEN/CLOSED 行进入只读详情：摘要、分区、预期行、实收、库位、登记人和时间', async () => {
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-150-A')).getByRole('button', { name: '查看详情' }));
  await flush(8);

  expect(sessionCalls()).toEqual([`${SESSIONS_PATH}/${OPEN_SESSION_ID}`]);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-150-A',
  })).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-counting-session-detail')).toBeInTheDocument();

  expect(field(dialog, '送货单号')).toHaveTextContent('DN-150-A');
  expect(field(dialog, '状态')).toHaveTextContent('登记中');
  expect(field(dialog, '船号')).toHaveTextContent('H-150-A、H-150-A2');
  expect(field(dialog, '托盘（已登记 / 未登记 / 共）')).toHaveTextContent('1 / 1 / 2');
  expect(field(dialog, '无托盘货池（已登记 / 未登记 / 共）')).toHaveTextContent('1 / 1 / 2');
  expect(field(dialog, '行（已登记 / 未登记 / 共）')).toHaveTextContent('3 / 2 / 5');
  expect(field(dialog, '开单人')).toHaveTextContent('manager1');
  expect(field(dialog, '开单时间')).toHaveTextContent('2026-12-25 08:00');
  expect(field(dialog, '结束人')).toHaveTextContent('—');
  expect(field(dialog, '结束时间')).toHaveTextContent('—');

  const unregistered = within(dialog).getByTestId('prewarehouse-counting-unregistered-objects');
  expect(unregistered).toHaveTextContent('未登记对象（1）');
  const poolCard = within(unregistered).getByTestId('prewarehouse-counting-object');
  expect(poolCard).toHaveAttribute('data-object-id', POOL_OBJECT_ID);
  expect(poolCard).toHaveTextContent('无托盘货池');
  expect(poolCard).toHaveTextContent('池物资 · 池规格');
  expect(poolCard).toHaveTextContent('行数 1 · 应收合计 7.5');
  expect(within(poolCard).getByTestId('prewarehouse-counting-object-lines'))
    .toHaveTextContent('D-POOL-1');
  const poolLines = within(poolCard).getByTestId('prewarehouse-counting-object-lines');
  const poolCells = within(poolLines).getAllByRole('row')[1].querySelectorAll('td');
  expect(Array.from(poolCells, (cell) => cell.textContent)).toEqual([
    'D-POOL-1', '池物资明细', '件', '7.5', '—',
  ]);
  expect(within(poolCard).queryByTestId('prewarehouse-counting-registration')).toBeNull();

  const registered = within(dialog).getByTestId('prewarehouse-counting-registered-objects');
  expect(registered).toHaveTextContent('已登记对象（1）');
  const palletCard = within(registered).getByTestId('prewarehouse-counting-object');
  expect(palletCard).toHaveAttribute('data-object-id', PALLET_OBJECT_ID);
  expect(palletCard).toHaveTextContent('托盘组');
  expect(palletCard).toHaveTextContent('托盘号：P-150-1');
  expect(palletCard).toHaveTextContent('托盘描述：托盘规格');
  expect(palletCard).toHaveTextContent('行数 2 · 应收合计 9');
  expect(within(palletCard).getByTestId('prewarehouse-counting-registration'))
    .toHaveTextContent('实际库位');
  expect(within(palletCard).getByText('A-01-02')).toBeInTheDocument();
  expect(within(palletCard).getByText('receiver1')).toBeInTheDocument();
  expect(within(palletCard).getByText('2026-12-25 09:11:12')).toBeInTheDocument();

  const lineRows = within(within(palletCard).getByTestId('prewarehouse-counting-object-lines'))
    .getAllByRole('row').slice(1);
  expect(lineRows.map((row) => Array.from(row.querySelectorAll('td'), (cell) => cell.textContent)))
    .toEqual([
      ['D-PAL-1', '托盘物资一', '件', '4', '4'],
      ['—', '托盘物资二', '套', '5', '4.5'],
    ]);

  const dialogText = dialog.textContent;
  expect(dialogText).not.toMatch(/POISON|undefined|null|NaN/);
  expect(dialogText).not.toMatch(/库存数量|累计出库|实际在库|差异|实际入库数量/);
  const actionLabels = within(dialog).getAllByRole('button')
    .map((button) => button.getAttribute('aria-label') || button.textContent);
  expect(actionLabels.every((label) => /^关闭/.test(label))).toBe(true);
  expectNoWrites();
});

test('详情加载中提示、失败保留浮窗并可重试恢复，结束单显示后端结束人和时间', async () => {
  const gate = deferred();
  renderPage();
  await flush();
  server.override = (path) => (
    urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}`
      ? gate.promise
      : undefined
  );
  fireEvent.click(within(rowFor('DN-150-A')).getByRole('button', { name: '查看详情' }));
  await flush();
  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('正在加载清点详情…')).toBeInTheDocument();

  gate.resolve(errorJson({ error: 'temporary_failure' }));
  await flush(8);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('alert')).toHaveTextContent(
    '送货单清点详情加载失败 → 请点击「重试」再试。',
  );

  server.override = null;
  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await flush(8);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('会话概况')).toBeInTheDocument();
  expect(sessionCalls()).toHaveLength(2);

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await flush();
  expect(screen.queryByRole('dialog')).toBeNull();

  fireEvent.click(within(rowFor('DN-150-B')).getByRole('button', { name: '查看详情' }));
  await flush(8);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-150-B',
  })).toBeInTheDocument();
  expect(field(dialog, '状态')).toHaveTextContent('已结束');
  expect(field(dialog, '结束人')).toHaveTextContent('manager2');
  expect(field(dialog, '结束时间')).toHaveTextContent('2026-12-25 08:30');
});

test('关闭详情或切到另一单后，先发后到的响应不会覆盖当前浮窗', async () => {
  const oldGate = deferred();
  renderPage();
  await flush();
  server.override = (path) => (
    urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}`
      ? oldGate.promise
      : undefined
  );
  fireEvent.click(within(rowFor('DN-150-A')).getByRole('button', { name: '查看详情' }));
  await flush();
  let dialog = screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await flush();
  expect(screen.queryByRole('dialog')).toBeNull();

  fireEvent.click(within(rowFor('DN-150-B')).getByRole('button', { name: '查看详情' }));
  await flush(8);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-150-B',
  })).toBeInTheDocument();
  oldGate.resolve(okJson(DETAIL_OPEN));
  await flush(8);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '送货单清点详情 · DN-150-B',
  })).toBeInTheDocument();
  expect(within(dialog).queryByText('池物资 · 池规格')).toBeNull();
  expect(within(dialog).getByText('manager2')).toBeInTheDocument();
});

test('OPEN 详情自动刷新对象登记与 counts，不把旧响应或旧详情当新数据', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  fireEvent.click(within(rowFor('DN-150-A')).getByRole('button', { name: '查看详情' }));
  await flush(8);
  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-objects'))
    .toHaveTextContent('池物资 · 池规格');
  expect(within(dialog).getByTestId('prewarehouse-counting-registered-objects'))
    .toHaveTextContent('托盘号：P-150-1');

  server.notes = [DETAIL_OPEN_MOVED.session, NOTE_CLOSED, NOTE_NOT_STARTED];
  server.sessions[OPEN_SESSION_ID] = DETAIL_OPEN_MOVED;
  await advance(5000);
  await flush(10);

  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByTestId('prewarehouse-counting-unregistered-objects'))
    .not.toHaveTextContent('池物资 · 池规格');
  const registered = within(dialog).getByTestId('prewarehouse-counting-registered-objects');
  expect(registered).toHaveTextContent('已登记对象（2）');
  expect(registered).toHaveTextContent('池物资 · 池规格');
  expect(registered).toHaveTextContent('B-02-03');
  expect(registered).toHaveTextContent('receiver2');
  expect(registered).toHaveTextContent('2026-12-25 09:22:33');
  expect(field(dialog, '无托盘货池（已登记 / 未登记 / 共）')).toHaveTextContent('2 / 0 / 2');
  expect(field(dialog, '行（已登记 / 未登记 / 共）')).toHaveTextContent('4 / 1 / 5');
  expect(sessionCalls().length).toBeGreaterThanOrEqual(2);
});

test('轮询只有在上次请求完成后才排下一次；成功后更新数字，失败保留旧值并可重试', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  expect(notesCalls()).toHaveLength(1);

  const gate = deferred();
  server.override = (path) => (
    urlParts(path).pathname === NOTES_PATH ? gate.promise : undefined
  );
  await advance(5000);
  expect(notesCalls()).toHaveLength(2);
  await advance(15000);
  expect(notesCalls()).toHaveLength(2);

  const updated = { ...NOTE_OPEN, pallet_registered: 2, pallet_unregistered: 0, line_registered: 4, line_unregistered: 1 };
  gate.resolve(okJson({ warehouse_id: 1, delivery_notes: [updated, NOTE_CLOSED, NOTE_NOT_STARTED], total: 3 }));
  await flush(8);
  expect(rowFor('DN-150-A')).toHaveTextContent('2 / 0 / 2');
  expect(rowFor('DN-150-A')).toHaveTextContent('4 / 1 / 5');
  expect(notesCalls()).toHaveLength(2);

  server.override = null;
  server.failures.notes = 1;
  await advance(5000);
  expect(notesCalls()).toHaveLength(3);
  expect(rowFor('DN-150-A')).toHaveTextContent('2 / 0 / 2');
  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent('刷新失败，已保留上次成功数据 → 可点击「重试」。');
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '自动刷新中：每 5 秒',
  );

  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await flush(8);
  expect(screen.queryByText('刷新失败，已保留上次成功数据 → 可点击「重试」。')).toBeNull();
  expect(notesCalls()).toHaveLength(4);
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '自动刷新中',
  );
});

test('初次加载失败是独立错误空态，不显示假空仓；重试成功后进入正常进度', async () => {
  server.failures.notes = 1;
  renderPage();
  await flush();

  expect(screen.getByRole('alert')).toHaveTextContent(
    '送货单进度加载失败 → 请点击「重试」再试。',
  );
  expect(screen.queryByText('DN-150-A')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-counting-progress-empty')).toBeNull();
  expect(notesCalls()).toHaveLength(1);

  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
  await flush(8);
  expect(screen.getByText('DN-150-A')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(notesCalls()).toHaveLength(2);
});

test('全部 CLOSED 后不再自动请求，但手动刷新始终可用并采用新响应', async () => {
  vi.useFakeTimers();
  server.notes = [NOTE_CLOSED];
  renderPage();
  await flush();
  expect(notesCalls()).toHaveLength(1);
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '送货单均已结束，自动刷新已停止',
  );
  await advance(15000);
  expect(notesCalls()).toHaveLength(1);

  server.notes = [{ ...NOTE_CLOSED, pallet_registered: 1, pallet_unregistered: 0, line_registered: 2, line_unregistered: 1 }];
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await flush(8);
  expect(notesCalls()).toHaveLength(2);
  expect(rowFor('DN-150-B')).toHaveTextContent('1 / 0 / 1');
  expect(rowFor('DN-150-B')).toHaveTextContent('2 / 1 / 3');
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '送货单均已结束，自动刷新已停止',
  );
});

test('送货单进度空仓显示去导入入口、自动刷新停止，不冒充加载失败或假记录', async () => {
  server.notes = [];
  renderPage();
  await flush();
  expect(notesCalls()).toHaveLength(1);
  expect(screen.getByTestId('prewarehouse-counting-progress-empty')).toHaveTextContent(
    '当前仓库暂无待清点的送货单。',
  );
  expect(screen.getByRole('link', { name: '前往前置仓到货' })).toHaveAttribute(
    'href',
    '/shipyard-prewarehouse',
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '送货单均已结束，自动刷新已停止',
  );
  expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull();
  expectNoWrites();
});

test('页面隐藏暂停轮询并让迟到响应失效，恢复可见后重新请求新数据', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  expect(notesCalls()).toHaveLength(1);

  setVisibility('hidden');
  await flush();
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    '页面不可见，自动刷新已暂停',
  );
  await advance(10000);
  expect(notesCalls()).toHaveLength(1);

  const gate = deferred();
  server.override = (path) => (
    urlParts(path).pathname === NOTES_PATH ? gate.promise : undefined
  );
  setVisibility('visible');
  await flush(8);
  expect(notesCalls()).toHaveLength(2);

  setVisibility('hidden');
  await flush();
  const stale = { ...NOTE_OPEN, pallet_registered: 2, pallet_unregistered: 0, line_registered: 4, line_unregistered: 1 };
  gate.resolve(okJson({ warehouse_id: 1, delivery_notes: [stale], total: 1 }));
  await flush(8);
  expect(rowFor('DN-150-A')).toHaveTextContent('1 / 1 / 2');
  expect(rowFor('DN-150-A')).toHaveTextContent('3 / 2 / 5');

  server.override = null;
  server.notes = [stale];
  setVisibility('visible');
  await flush(8);
  expect(notesCalls()).toHaveLength(3);
  expect(rowFor('DN-150-A')).toHaveTextContent('2 / 0 / 2');
});

test('切到齐套页签卸载进度并停止定时器，迟到进度响应不污染齐套页；返回后重新加载', async () => {
  vi.useFakeTimers();
  renderPage();
  await flush();
  expect(notesCalls()).toHaveLength(1);

  const gate = deferred();
  server.override = (path) => (
    urlParts(path).pathname === NOTES_PATH ? gate.promise : undefined
  );
  await advance(5000);
  expect(notesCalls()).toHaveLength(2);

  fireEvent.click(screen.getByRole('tab', { name: '清单齐套' }));
  await flush(8);
  expect(currentLocation.search).toBe('?tab=checklists');
  expect(screen.queryByTestId('prewarehouse-counting-progress')).toBeNull();
  expect(screen.getByTestId('prewarehouse-counting-checklists')).toBeInTheDocument();
  expect(checklistCalls()).toHaveLength(1);

  const stale = { ...NOTE_OPEN, pallet_registered: 2, pallet_unregistered: 0 };
  gate.resolve(okJson({ warehouse_id: 1, delivery_notes: [stale], total: 1 }));
  await flush(8);
  expect(screen.queryByText('DN-150-A')).toBeNull();
  expect(notesCalls()).toHaveLength(2);
  await advance(10000);
  expect(notesCalls()).toHaveLength(2);
  expect(checklistCalls()).toHaveLength(1);

  server.override = null;
  fireEvent.click(screen.getByRole('tab', { name: '送货单进度' }));
  await flush(8);
  expect(currentLocation.search).toBe('?tab=progress');
  expect(notesCalls()).toHaveLength(3);
  expect(rowFor('DN-150-A')).toHaveTextContent('1 / 1 / 2');
});

test('切仓取消旧仓轮询与详情：旧待完成响应迟到不覆盖新仓，浮窗关闭', async () => {
  const detailGate = deferred();
  server.notesByWarehouse = { 1: [NOTE_OPEN], 2: [NOTE_WAREHOUSE_2] };
  server.checklistsByWarehouse = { 1: [CHECKLIST_A], 2: [CHECKLIST_B] };
  server.override = (path) => (
    urlParts(path).pathname === `${SESSIONS_PATH}/${OPEN_SESSION_ID}`
      ? detailGate.promise
      : undefined
  );
  const view = renderPage(`${ROUTE}?tab=progress`);
  await flush();
  fireEvent.click(within(rowFor('DN-150-A')).getByRole('button', { name: '查看详情' }));
  await flush();
  expect(screen.getByText('正在加载清点详情…')).toBeInTheDocument();

  warehouseState.warehouseId = 2;
  view.rerender(routerTree(`${ROUTE}?tab=progress`));
  await flush(8);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByText('DN-150-W2')).toBeInTheDocument();
  expect(screen.queryByText('DN-150-A')).toBeNull();
  detailGate.resolve(okJson(DETAIL_OPEN));
  await flush(8);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('DN-150-A')).toBeNull();
  expect(screen.getByText('DN-150-W2')).toBeInTheDocument();
  server.override = null;
});

test('齐套页签由 URL 恢复：只 GET checklists，展示 9 列、逐行汇总、Decimal 与显著口径说明', async () => {
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);

  expect(server.calls).toEqual([
    `${CHECKLISTS_PATH}?warehouse_id=1&limit=50&offset=0`,
  ]);
  expect(screen.getByRole('tab', { name: '清单齐套' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  expect(screen.getByTestId('prewarehouse-counting-checklist-disclaimer')).toHaveTextContent(
    '未结束的送货单待定；已结束但未登记的行实收按 0，缺件/超收逐行判断。',
  );
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '来源清单文件 / 工作表',
    '导入时间',
    '待定',
    '正常',
    '缺件',
    '超收',
    '清单应收合计',
    '累计实收合计',
    '操作',
  ]);

  const rowA = rowFor('150-清点A.xlsx');
  expect(rowA).toHaveTextContent('工作表：交货明细');
  expect(rowA).toHaveTextContent('2026-12-25 10:00');
  expect(rowA).toHaveTextContent('1');
  expect(rowA).toHaveTextContent('18');
  expect(rowA).toHaveTextContent('15');
  expect(rowA).not.toHaveTextContent('18.0000');
  expect(rowA).not.toHaveTextContent('15.0000');
  expect(rowA).not.toHaveTextContent('POISON');
  expect(within(rowA).getByRole('button', { name: '查看明细' })).toBeInTheDocument();
  expect(screen.getByText('第 1 / 1 页（共 2 条）')).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-counting-page').textContent).not.toMatch(
    /库存数量|累计出库|实际在库|差异/,
  );
  expectNoWrites();
});

test('齐套首次加载显示独立 loading，不冒充空仓；响应后替换为记录', async () => {
  const gate = deferred();
  server.override = (path) => (
    urlParts(path).pathname === CHECKLISTS_PATH ? gate.promise : undefined
  );
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(4);
  expect(screen.getByText('正在加载…')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-counting-checklists-empty')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(checklistCalls()).toHaveLength(1);

  gate.resolve(okJson({
    warehouse_id: 1,
    checklists: [CHECKLIST_A, CHECKLIST_B],
    total: 2,
    limit: 50,
    offset: 0,
  }));
  await flush(8);
  expect(screen.queryByText('正在加载…')).toBeNull();
  expect(screen.getByText('150-清点A.xlsx')).toBeInTheDocument();
  expect(screen.getByText('第 1 / 1 页（共 2 条）')).toBeInTheDocument();
});

test('齐套分页 50/页并按 total 显示页数；翻页保留仓库不写 URL，刷新与切仓归 offset 0', async () => {
  server.checklists = makeChecklists(52);
  server.checklistsByWarehouse = {
    2: [{ ...CHECKLIST_B, source_file_name: '150-西仓来源.xlsx' }],
  };
  const view = renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  expect(screen.getByText('150-分页清单-0.xlsx')).toBeInTheDocument();
  expect(screen.getByText('第 1 / 2 页（共 52 条）')).toBeInTheDocument();
  expect(currentLocation.search).toBe('?tab=checklists');

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await flush(8);
  expect(await screen.findByText('150-分页清单-50.xlsx')).toBeInTheDocument();
  let params = queryParams(checklistCalls().at(-1));
  expect(params.get('warehouse_id')).toBe('1');
  expect(params.get('offset')).toBe('50');
  expect(currentLocation.search).toBe('?tab=checklists');

  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await flush(8);
  expect(screen.getByText('150-分页清单-0.xlsx')).toBeInTheDocument();
  params = queryParams(checklistCalls().at(-1));
  expect(params.get('offset')).toBe('0');
  expect(params.get('warehouse_id')).toBe('1');

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await flush(8);
  expect(await screen.findByText('150-分页清单-50.xlsx')).toBeInTheDocument();
  warehouseState.warehouseId = 2;
  view.rerender(routerTree(`${ROUTE}?tab=checklists`));
  await flush(8);
  expect(screen.getByText('150-西仓来源.xlsx')).toBeInTheDocument();
  expect(screen.queryByText('150-分页清单-50.xlsx')).toBeNull();
  params = queryParams(checklistCalls().at(-1));
  expect(params.get('warehouse_id')).toBe('2');
  expect(params.get('offset')).toBe('0');
});

test('齐套空仓与错误空态分开；失败可重试恢复并保持 50/页与 total', async () => {
  server.checklists = [];
  const view = renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  expect(screen.getByTestId('prewarehouse-counting-checklists-empty')).toHaveTextContent(
    '当前仓库暂无来源清单。',
  );
  expect(screen.getByRole('link', { name: '前往前置仓到货' })).toHaveAttribute(
    'href',
    '/shipyard-prewarehouse',
  );
  expect(screen.queryByRole('alert')).toBeNull();
  view.unmount();

  cleanup();
  server.checklists = [CHECKLIST_A, CHECKLIST_B];
  server.failures.checklists = 1;
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  expect(screen.getByRole('alert')).toHaveTextContent(
    '清单齐套表加载失败 → 请点击「重试」再试。',
  );
  expect(screen.queryByText('150-清点A.xlsx')).toBeNull();

  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
  await flush(8);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('150-清点A.xlsx')).toBeInTheDocument();
  const params = queryParams(checklistCalls().at(-1));
  expect(params.get('limit')).toBe('50');
  expect(params.get('offset')).toBe('0');
  expect(screen.getByText('第 1 / 1 页（共 2 条）')).toBeInTheDocument();
});

test('点击清单行打开只读明细：按后端行序、11 列，PENDING 实收为横线，CLOSED 未登记实收为 0', async () => {
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  fireEvent.click(screen.getByText('150-清点A.xlsx'));
  await flush(8);

  expect(checklistDetailCalls()).toEqual([`${CHECKLISTS_PATH}/${IMPORT_A_ID}`]);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', {
    name: '清单齐套明细 · 150-清点A.xlsx',
  })).toBeInTheDocument();
  expect(within(dialog).getByText('来源清单')).toBeInTheDocument();
  expect(field(dialog, '来源清单文件')).toHaveTextContent('150-清点A.xlsx');
  expect(field(dialog, '工作表')).toHaveTextContent('交货明细');
  expect(field(dialog, '导入时间')).toHaveTextContent('2026-12-25 10:00');
  expect(field(dialog, '清单行数')).toHaveTextContent('4');

  const table = within(dialog).getByTestId('prewarehouse-counting-checklist-lines');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '送货单号',
    '船号',
    '托盘号 / 无托盘池',
    '物资名称',
    '规格',
    '图号',
    '应收数量',
    '实收数量',
    '会话状态',
    '登记情况',
    '齐套结果',
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  const cells = rows.map((row) => Array.from(
    row.querySelectorAll('td'),
    (cell) => cell.textContent,
  ));
  expect(cells).toEqual([
    ['DN-150-A', 'H-150-A', 'P-150-1', '托盘物资一', '托盘规格', 'D-PEND', '4', '—', '登记中', '已登记', '待定'],
    ['DN-150-B', 'H-150-B', 'P-150-2', '超收托盘物资', '超收规格', 'D-OVER', '5', '6', '已结束', '已登记', '超收'],
    ['DN-150-D', 'H-150-D', 'P-150-3', '正常托盘物资', '正常规格', 'D-NORMAL', '2.5', '2.5', '已结束', '已登记', '正常'],
    ['DN-150-B', 'H-150-B', '无托盘池：缺件池物资', '缺件池物资', '缺件池规格', 'D-SHORT', '3', '0', '已结束', '未登记', '缺件'],
  ]);
  expect(dialog.textContent).not.toMatch(/POISON|undefined|null|NaN/);
  expect(dialog.textContent).not.toMatch(/差异|库存数量|累计出库|实际在库/);
  expectNoWrites();
});

test('清单明细加载失败保留浮窗，经“查看明细”按钮重试后展示后端明细', async () => {
  server.checklistDetailFailures[IMPORT_A_ID] = 1;
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  const row = rowFor('150-清点A.xlsx');
  fireEvent.click(within(row).getByRole('button', { name: '查看明细' }));
  await flush(8);
  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('alert')).toHaveTextContent(
    '清单齐套明细加载失败 → 请点击「重试」再试。',
  );

  fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
  await flush(8);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByTestId('prewarehouse-counting-checklist-lines'))
    .toHaveTextContent('D-SHORT');
  expect(checklistDetailCalls()).toHaveLength(2);

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  await flush();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('清单明细关闭后迟到响应不会重开浮窗', async () => {
  const gate = deferred();
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  server.override = (path) => (
    urlParts(path).pathname === `${CHECKLISTS_PATH}/${IMPORT_A_ID}`
      ? gate.promise
      : undefined
  );
  fireEvent.click(within(rowFor('150-清点A.xlsx')).getByRole('button', { name: '查看明细' }));
  await flush();
  expect(screen.getByText('正在加载清单明细…')).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
  await flush();
  gate.resolve(okJson(DETAIL_CHECKLIST_A));
  await flush(8);
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('页签用 URL tab=progress|checklists 持久化，切换和浏览器返回都不丢；非法值回退进度', async () => {
  renderPage();
  await flush();
  expect(currentLocation.search).toBe('');

  fireEvent.click(screen.getByRole('tab', { name: '清单齐套' }));
  await flush(8);
  expect(currentLocation.search).toBe('?tab=checklists');
  expect(checklistCalls()).toHaveLength(1);

  fireEvent.click(screen.getByRole('tab', { name: '送货单进度' }));
  await flush(8);
  expect(currentLocation.search).toBe('?tab=progress');
  expect(screen.getByTestId('prewarehouse-counting-progress')).toBeInTheDocument();

  act(() => navigatorRef(-1));
  await flush(8);
  expect(currentLocation.search).toBe('?tab=checklists');
  expect(screen.getByTestId('prewarehouse-counting-checklists')).toBeInTheDocument();

  cleanup();
  server.calls = [];
  renderPage(`${ROUTE}?tab=not-a-tab`);
  await flush(8);
  expect(screen.getByRole('tab', { name: '送货单进度' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  expect(notesCalls()).toHaveLength(1);
  expect(checklistCalls()).toHaveLength(0);
});

test('无仓不请求任何 counting 接口，不回退旧数据并显示既有选仓提示', async () => {
  warehouseState.warehouseId = null;
  renderPage(`${ROUTE}?tab=checklists`);
  await flush(8);
  expect(server.calls).toEqual([]);
  expect(screen.getByRole('heading', { name: '前置仓清点' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
});

test('英文界面使用清点独立英文文案、状态、列与空值表达', async () => {
  await i18n.changeLanguage('en');
  renderPage();
  await flush(8);
  expect(screen.getByRole('heading', { name: 'Pre-warehouse counting' })).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Delivery note progress' })).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: 'Checklist reconciliation' })).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-counting-disclaimer')).toHaveTextContent(
    'Counting reflects this arrival only; an unregistered item in this count is not a final conclusion about the checklist.',
  );
  expect(screen.getByTestId('prewarehouse-counting-refresh-status')).toHaveTextContent(
    'Auto-refreshing every 5 seconds',
  );
  expect(screen.getByText('Not started')).toBeInTheDocument();
  expect(screen.getByText('Counting')).toBeInTheDocument();
  expect(screen.getByText('Closed')).toBeInTheDocument();
  expect(rowFor('DN-150-A')).toHaveTextContent('1 / 1 / 2');
  expect(rowFor('DN-150-A')).toHaveTextContent('View details');
  expect(screen.getByTestId('prewarehouse-counting-last-updated')).toHaveTextContent(
    /^Last updated:/,
  );
  expect(screen.getByText('Not started — open and register it in the mini program'))
    .toBeInTheDocument();
});

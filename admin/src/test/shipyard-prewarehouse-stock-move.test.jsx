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
  user: { role: 'ADMIN', allowed_pages: ['inbound'] },
  warehouseId: 1,
}));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: runtime.user }),
}));
vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: runtime.warehouseId }),
}));

import { changeLocale } from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseLocations from '../pages/ShipyardPrewarehouseLocations.jsx';
import {
  buildStockMovePayload,
  stockMovePath,
} from '../utils/shipyardStockMoves.js';

const ROUTE = '/shipyard-prewarehouse/locations';
const BASE = '/shipyard/prewarehouse';
const OBJECTS_PATH = `${BASE}/in-stock-objects`;
const LOCATIONS_PATH = `${BASE}/in-stock-locations`;
const OBJECT_ID = 'drawing:11111111-1111-4111-8111-111111111111';
const OBJECT_ID_2 = 'drawing:22222222-2222-4222-8222-222222222222';
const DETAIL_1 = `${OBJECTS_PATH}/${encodeURIComponent(OBJECT_ID)}`;
const DETAIL_2 = `${OBJECTS_PATH}/${encodeURIComponent(OBJECT_ID_2)}`;
const OLD_LOCATIONS = ['LOC-OLD-A', 'LOC-OLD-B'];

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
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

function makeSpecs(withReceipts = true) {
  return [
    {
      material_spec: '规格甲',
      actual_quantity: '10.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '8.0000',
      stock_status: 'PARTIAL_OUT',
      receipts: withReceipts ? [{
        receipt_id: 'receipt-1',
        event_id: 'event-1',
        entry_mode: 'DRAWING',
        delivery_note_no: 'DN-208-1',
        actual_storage_location: 'OLD-RECEIPT-1',
        actual_quantity: '10.0000',
        reported_quantity: '10.0000',
        recorded_by: 'receiver1',
        recorded_at: '2026-12-20T09:00:00',
        source_snapshot_count: 1,
        label_photos: [],
      }] : [],
    },
    {
      material_spec: null,
      actual_quantity: '5.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '5.0000',
      stock_status: 'IN_STOCK',
      receipts: withReceipts ? [{
        receipt_id: 'receipt-2',
        event_id: 'event-2',
        entry_mode: 'DRAWING',
        delivery_note_no: 'DN-208-2',
        actual_storage_location: 'OLD-RECEIPT-2',
        actual_quantity: '5.0000',
        reported_quantity: '5.0000',
        recorded_by: 'receiver2',
        recorded_at: '2026-12-20T09:30:00',
        source_snapshot_count: 1,
        label_photos: [],
      }] : [],
    },
  ];
}

function makeObject(overrides = {}) {
  return {
    object_type: 'DRAWING',
    object_id: OBJECT_ID,
    has_pallet: false,
    ship_no: 'H-208',
    pallet_no: null,
    pallet_nos: [],
    drawing_no: 'D-208',
    drawing_nos: ['D-208'],
    item_name: null,
    item_names: ['物资甲', '物资乙'],
    specification_count: 2,
    specifications: makeSpecs(false),
    actual_storage_location: null,
    actual_storage_locations: [...OLD_LOCATIONS],
    item_count: 2,
    actual_quantity_total: '15.0000',
    outbound_quantity_total: '2.0000',
    remaining_quantity_total: '13.0000',
    stock_status: 'PARTIAL_OUT',
    received_at: '2026-12-20T09:00:00',
    received_by: 'receiver1',
    delivery_note_nos: ['DN-208-1', 'DN-208-2'],
    import_ids: [],
    sources: [],
    storage_moves: [],
    ...overrides,
  };
}

function makeMove(overrides = {}) {
  return {
    move_id: 'move-1',
    object_id: OBJECT_ID,
    warehouse_id: 1,
    from_locations: ['LOC-1'],
    to_location: 'LOC-2',
    note: '',
    moved_by: 'op1',
    moved_at: '2026-12-27T10:00:00',
    ...overrides,
  };
}

function installServer(options = {}) {
  const records = new Map();
  const detailSpecs = new Map();
  let moveSequence = 0;
  function addRecord(warehouseId, overrides = {}, moves = []) {
    const object = makeObject({ ...overrides, storage_moves: moves });
    records.set(object.object_id, { warehouseId, object });
    detailSpecs.set(object.object_id, makeSpecs(true));
  }
  addRecord(1, options.objectOverrides || {}, options.moves || []);
  addRecord(2, {
    object_id: OBJECT_ID_2,
    ship_no: 'H-209',
    drawing_no: 'D-209',
    drawing_nos: ['D-209'],
    actual_storage_locations: ['W2-LOC'],
    actual_storage_location: 'W2-LOC',
  });

  function objectsFor(warehouseId) {
    return [...records.values()]
      .filter((record) => record.warehouseId === warehouseId)
      .map((record) => record.object);
  }
  function summaryFor(warehouseId) {
    const buckets = new Map();
    for (const object of objectsFor(warehouseId)) {
      for (const location of object.actual_storage_locations || []) {
        const current = buckets.get(location) || {
          actual_storage_location: location,
          object_count: 0,
          item_count: 0,
          actual_quantity_total: '0',
        };
        current.object_count += 1;
        current.item_count += Number(object.item_count) || 0;
        current.actual_quantity_total = String(
          Number(current.actual_quantity_total) + Number(object.actual_quantity_total || 0),
        );
        buckets.set(location, current);
      }
    }
    return [...buckets.values()];
  }
  function applyMove(objectId, body) {
    const record = records.get(objectId);
    if (!record) return null;
    moveSequence += 1;
    const move = makeMove({
      move_id: `move-${moveSequence}`,
      object_id: objectId,
      warehouse_id: record.warehouseId,
      from_locations: [...(record.object.actual_storage_locations || [])],
      to_location: body.to_location,
      note: body.note ?? '',
      moved_by: 'mover1',
      moved_at: '2026-12-28T12:00:00',
    });
    record.object = {
      ...record.object,
      actual_storage_location: body.to_location,
      actual_storage_locations: [body.to_location],
      storage_moves: [...(record.object.storage_moves || []), move],
    };
    records.set(objectId, record);
    return move;
  }

  api.get.mockImplementation(async (path) => {
    if (path === DETAIL_1 || path === DETAIL_2) {
      const objectId = path === DETAIL_1 ? OBJECT_ID : OBJECT_ID_2;
      const record = records.get(objectId);
      return jsonResponse({
        object: record.object,
        specifications: detailSpecs.get(objectId),
        items: [],
        sources: [],
      });
    }
    if (path.startsWith(`${OBJECTS_PATH}?`)) {
      const url = new URL(path, 'http://localhost');
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      return jsonResponse({
        objects: objectsFor(warehouseId),
        total: objectsFor(warehouseId).length,
      });
    }
    if (path.startsWith(`${LOCATIONS_PATH}?`)) {
      const url = new URL(path, 'http://localhost');
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      return jsonResponse({ locations: summaryFor(warehouseId) });
    }
    return jsonResponse({ error: 'not found' }, 404);
  });

  api.post.mockImplementation(async (path, body) => {
    const suffix = '/moves';
    if (!path.startsWith(`${OBJECTS_PATH}/`) || !path.endsWith(suffix)) {
      return jsonResponse({ error: 'not found' }, 404);
    }
    const encoded = path.slice(`${OBJECTS_PATH}/`.length, -suffix.length);
    const objectId = decodeURIComponent(encoded);
    const move = applyMove(objectId, body);
    if (!move) return jsonResponse({ error: 'prewarehouse_stock_move_not_found' }, 404);
    return jsonResponse({
      move,
      object: { object: records.get(objectId).object, specifications: detailSpecs.get(objectId) },
    }, 201);
  });

  return { records, applyMove, objectsFor, summaryFor };
}

function pageTree() {
  return (
    <MemoryRouter initialEntries={[ROUTE]}>
      <Routes>
        <Route path={ROUTE} element={<ShipyardPrewarehouseLocations />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderPage() {
  return render(pageTree());
}

async function waitForListed(shipNo = 'H-208') {
  await screen.findByText(shipNo);
}

function rowFor(shipNo = 'H-208') {
  return screen.getByText(shipNo).closest('tr');
}

function getPaths() {
  return api.get.mock.calls.map(([path]) => path);
}

function listCalls(warehouseId = 1) {
  return getPaths().filter((path) => {
    if (!path.startsWith(`${OBJECTS_PATH}?`)) return false;
    const url = new URL(path, 'http://localhost');
    return url.searchParams.get('limit') === '50'
      && url.searchParams.get('warehouse_id') === String(warehouseId);
  });
}

function locationCalls(warehouseId = 1) {
  return getPaths().filter((path) => {
    if (!path.startsWith(`${LOCATIONS_PATH}?`)) return false;
    const url = new URL(path, 'http://localhost');
    return url.searchParams.get('warehouse_id') === String(warehouseId);
  });
}

function detailCalls(path = DETAIL_1) {
  return getPaths().filter((value) => value === path);
}

async function openRowMove(shipNo = 'H-208') {
  fireEvent.click(within(rowFor(shipNo)).getByTestId('prewarehouse-row-move'));
  return screen.findByRole('dialog', { name: '移库' });
}

async function openDetail(
  shipNo = 'H-208',
  detailButtonName = '查看详情',
  detailDialogName = '在库对象详情',
) {
  fireEvent.click(within(rowFor(shipNo)).getByRole('button', { name: detailButtonName }));
  const dialog = await screen.findByRole('dialog', { name: detailDialogName });
  await within(dialog).findByTestId('prewarehouse-instock-move-history');
  return dialog;
}

async function openDetailMove(dialogName = '移库') {
  fireEvent.click(screen.getByTestId('prewarehouse-detail-move'));
  return screen.findByRole('dialog', { name: dialogName });
}

function fillMove(dialog, { location, note } = {}) {
  if (location !== undefined) {
    fireEvent.change(within(dialog).getByLabelText(/目标库位/), {
      target: { value: location },
    });
  }
  if (note !== undefined) {
    fireEvent.change(within(dialog).getByLabelText(/备注/), {
      target: { value: note },
    });
  }
}

function clickSubmit(dialog) {
  fireEvent.click(within(dialog).getByTestId('prewarehouse-move-submit'));
}

beforeEach(async () => {
  cleanup();
  vi.clearAllMocks();
  runtime.user = { role: 'ADMIN', allowed_pages: ['inbound'] };
  runtime.warehouseId = 1;
  await changeLocale('zh-CN');
});

afterEach(async () => {
  cleanup();
  vi.clearAllMocks();
  await changeLocale('zh-CN');
});

describe('F208 移库入口按页面权与写角色门控', () => {
  test.each([
    ['ADMIN', { role: 'ADMIN', allowed_pages: [] }, true],
    ['SHIPYARD_MANAGER', { role: 'SHIPYARD_MANAGER', allowed_pages: ['inbound'] }, true],
    ['RECEIVER', { role: 'RECEIVER', allowed_pages: ['inbound'] }, true],
    ['VIEWER', { role: 'VIEWER', allowed_pages: ['inbound'] }, false],
    ['OUTBOUND', { role: 'OUTBOUND', allowed_pages: ['inbound'] }, false],
  ])('%s 的行与详情移库入口%s', async (_, user, writable) => {
    runtime.user = user;
    installServer();
    renderPage();
    await waitForListed();
    expect(within(rowFor()).queryByTestId('prewarehouse-row-move'))
      .toEqual(writable ? expect.anything() : null);
    const detail = await openDetail();
    expect(within(detail).queryByTestId('prewarehouse-detail-move'))
      .toEqual(writable ? expect.anything() : null);
    expect(api.post).not.toHaveBeenCalled();
  });

  test('无 inbound 页面权（含写角色）不请求列表/汇总/详情，也不显示任何移库入口', async () => {
    runtime.user = { role: 'RECEIVER', allowed_pages: ['shipyard-outbound'] };
    installServer();
    renderPage();
    expect(await screen.findByTestId('prewarehouse-locations-no-access'))
      .toHaveTextContent('当前账号没有在库状态页面权限');
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
    expect(screen.queryByTestId('prewarehouse-row-move')).toBeNull();
  });
});

describe('F208 移库输入校验与请求体', () => {
  test('纯函数：trim、省略空备注、仅两个字段', () => {
    expect(buildStockMovePayload('  A-01  ', '  ')).toEqual({
      ok: true,
      fieldErrors: {},
      payload: { to_location: 'A-01' },
    });
    expect(buildStockMovePayload(' A-01 ', ' 备注 ')).toEqual({
      ok: true,
      fieldErrors: {},
      payload: { to_location: 'A-01', note: '备注' },
    });
    expect(Object.keys(buildStockMovePayload('A', 'x').payload)).toEqual(['to_location', 'note']);
  });

  test.each([
    ['空目标', '', '', { to_location: 'required' }],
    ['空白目标', '   ', '', { to_location: 'required' }],
    ['目标过长', 'A'.repeat(256), '', { to_location: 'tooLong' }],
    ['目标含 NUL', 'A\0B', '', { to_location: 'nul' }],
    ['备注过长', 'A', 'N'.repeat(501), { note: 'tooLong' }],
    ['备注含 NUL', 'A', 'N\0', { note: 'nul' }],
  ])('%s：本地拒绝且不产生 payload', (_, location, note, errors) => {
    const built = buildStockMovePayload(location, note);
    expect(built.ok).toBe(false);
    expect(built.fieldErrors).toEqual(errors);
    expect(built.payload).toBeUndefined();
  });

  test('长度边界 255/500 可提交', () => {
    expect(buildStockMovePayload('A'.repeat(255), 'N'.repeat(500)).ok).toBe(true);
  });

  test('打开移库浮窗展示对象、全部规格、多库位与整对象说明；空目标本地报错且不发请求', async () => {
    installServer();
    renderPage();
    await waitForListed();
    const dialog = await openRowMove();
    expect(within(dialog).getByText('H-208')).toBeInTheDocument();
    expect(within(dialog).getByText('D-208')).toBeInTheDocument();
    expect(within(dialog).getByText('图号')).toBeInTheDocument();
    expect(within(dialog).getByTestId('prewarehouse-move-current'))
      .toHaveTextContent('LOC-OLD-A、LOC-OLD-B');
    expect(within(dialog).getAllByTestId('prewarehouse-move-spec')).toHaveLength(2);
    expect(dialog).toHaveTextContent('规格甲');
    expect(dialog).toHaveTextContent('未填规格');
    expect(dialog).toHaveTextContent('全部规格与全部剩余量一起移动，不按规格或数量拆分');
    clickSubmit(dialog);
    expect(await within(dialog).findByText('目标库位必填。')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  test('取消不提交，输入随浮窗关闭丢弃', async () => {
    installServer();
    renderPage();
    await waitForListed();
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-CANCEL', note: '不会提交' });
    fireEvent.click(within(dialog).getByTestId('prewarehouse-move-cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '移库' })).toBeNull());
    expect(api.post).not.toHaveBeenCalled();
    const reopened = await openRowMove();
    expect(within(reopened).getByLabelText(/目标库位/)).toHaveValue('');
    expect(within(reopened).getByLabelText(/备注/)).toHaveValue('');
  });

  test('缺失当前库位时统一显示未记录库位（列表与浮窗）', async () => {
    installServer({ objectOverrides: {
      actual_storage_locations: [],
      actual_storage_location: null,
    } });
    renderPage();
    await waitForListed();
    expect(rowFor()).toHaveTextContent('未记录库位');
    const dialog = await openRowMove();
    expect(within(dialog).getByTestId('prewarehouse-move-current'))
      .toHaveTextContent('未记录库位');
  });
});

describe('F208 移库成功与真实重取', () => {
  test('列表发起：双提交只 POST 一次，trim 载荷只含 to_location/note，成功后重取列表与库位汇总并显示新位置/记录数', async () => {
    const server = installServer();
    renderPage();
    await waitForListed();
    const beforeList = listCalls().length;
    const beforeLocations = locationCalls().length;
    const dialog = await openRowMove();
    fillMove(dialog, { location: '  LOC-NEW  ', note: '  移到新库位  ' });
    clickSubmit(dialog);
    clickSubmit(dialog);

    const notice = await screen.findByTestId('prewarehouse-move-success');
    expect(notice).toHaveTextContent(
      '已移库：LOC-OLD-A、LOC-OLD-B → LOC-NEW，操作人：mover1',
    );
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][0]).toBe(stockMovePath(OBJECT_ID));
    expect(api.post.mock.calls[0][0]).toBe(
      `${OBJECTS_PATH}/drawing%3A11111111-1111-4111-8111-111111111111/moves`,
    );
    expect(api.post.mock.calls[0][1]).toEqual({
      to_location: 'LOC-NEW',
      note: '移到新库位',
    });
    expect(Object.keys(api.post.mock.calls[0][1]).sort()).toEqual(['note', 'to_location']);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '移库' })).toBeNull();
      expect(rowFor()).toHaveTextContent('LOC-NEW');
      expect(screen.getByTestId('prewarehouse-move-count')).toHaveTextContent('移库记录 1 条');
    });
    expect(listCalls().length).toBeGreaterThan(beforeList);
    expect(locationCalls().length).toBeGreaterThan(beforeLocations);
    expect(server.records.get(OBJECT_ID).object.actual_storage_locations).toEqual(['LOC-NEW']);
    expect(server.summaryFor(1).map((item) => item.actual_storage_location)).toEqual(['LOC-NEW']);
  });

  test('详情发起：201 后关浮窗重取列表/库位汇总/详情；当前库位与新历史来自 GET，原 receipt 库位保持不变', async () => {
    const server = installServer({
      moves: [makeMove({
        move_id: 'move-initial',
        object_id: OBJECT_ID,
        from_locations: ['LOC-OLD-A', 'LOC-OLD-B'],
        to_location: 'LOC-1',
        note: '首次移库',
        moved_by: 'op0',
        moved_at: '2026-12-27T10:00:00',
      })],
      objectOverrides: {
        actual_storage_location: 'LOC-1',
        actual_storage_locations: ['LOC-1'],
      },
    });
    renderPage();
    await waitForListed();
    const detail = await openDetail();
    await within(detail).findByText('规格实收（2）');
    expect(within(detail).getByTestId('prewarehouse-instock-move-history'))
      .toHaveTextContent('移库记录（1）');
    expect(within(detail).getAllByTestId('prewarehouse-instock-move-row')).toHaveLength(1);
    expect(detail).toHaveTextContent('LOC-1');
    const beforeList = listCalls().length;
    const beforeLocations = locationCalls().length;
    const beforeDetail = detailCalls().length;
    const moveDialog = await openDetailMove();
    fillMove(moveDialog, { location: 'LOC-NEW' });
    clickSubmit(moveDialog);

    const notice = await screen.findByTestId('prewarehouse-move-success');
    expect(notice).toHaveTextContent('已移库：LOC-1 → LOC-NEW，操作人：mover1');
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post.mock.calls[0][1]).toEqual({ to_location: 'LOC-NEW' });
    expect(Object.keys(api.post.mock.calls[0][1])).toEqual(['to_location']);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '移库' })).toBeNull();
      const refreshed = screen.getByRole('dialog', { name: '在库对象详情' });
      expect(refreshed).toHaveTextContent('LOC-NEW');
      expect(within(refreshed).getAllByTestId('prewarehouse-instock-move-row')).toHaveLength(2);
    });
    const refreshed = screen.getByRole('dialog', { name: '在库对象详情' });
    expect(within(refreshed).getByTestId('prewarehouse-instock-move-history'))
      .toHaveTextContent('移库记录（2）');
    const rows = within(refreshed).getAllByTestId('prewarehouse-instock-move-row');
    expect(rows[0]).toHaveTextContent('op0');
    expect(rows[0]).toHaveTextContent('LOC-OLD-A、LOC-OLD-B → LOC-1');
    expect(rows[1]).toHaveTextContent('mover1');
    expect(rows[1]).toHaveTextContent('LOC-1 → LOC-NEW');
    expect(rows[1]).not.toHaveTextContent('备注：');
    expect(detailCalls().length).toBeGreaterThan(beforeDetail);
    expect(listCalls().length).toBeGreaterThan(beforeList);
    expect(locationCalls().length).toBeGreaterThan(beforeLocations);
    expect(rows[0]).toHaveTextContent('首次移库');
    expect(server.records.get(OBJECT_ID).object.storage_moves).toHaveLength(2);

    const receipts = within(refreshed).getAllByTestId('prewarehouse-instock-receipt');
    expect(within(receipts[0]).getByText('原始实收库位')).toBeInTheDocument();
    expect(receipts[0]).toHaveTextContent('OLD-RECEIPT-1');
    expect(receipts[1]).toHaveTextContent('OLD-RECEIPT-2');
    const currentField = within(refreshed).getAllByText('当前实际库位')[0].closest('.prewarehouse-detail-field');
    expect(currentField).toHaveTextContent('LOC-NEW');
    expect(currentField).not.toHaveTextContent('OLD-RECEIPT-1');
  });
});

describe('F208 移库历史：顺序、转义与空态', () => {
  test('按返回升序逐条展示时间/操作人/原→新/备注，文本原样转义，无改删按钮', async () => {
    const escapedNote = '<img src=x onerror="alert(1)"> 备注文本';
    installServer({
      objectOverrides: {
        actual_storage_locations: ['LOC-2'],
        actual_storage_location: 'LOC-2',
      },
      moves: [
      makeMove({
        move_id: 'move-a',
        from_locations: ['LOC-OLD-A', 'LOC-OLD-B'],
        to_location: 'LOC-1',
        note: escapedNote,
        moved_by: '<b>操作人甲</b>',
        moved_at: '2026-12-27T10:00:00',
      }),
      makeMove({
        move_id: 'move-b',
        from_locations: ['LOC-1'],
        to_location: 'LOC-2',
        note: '第二条',
        moved_by: '操作人乙',
        moved_at: '2026-12-28T11:30:00',
      }),
      ],
    });
    renderPage();
    await waitForListed();
    expect(screen.getByTestId('prewarehouse-move-count')).toHaveTextContent('移库记录 2 条');
    expect(rowFor()).toHaveTextContent('LOC-2');
    const detail = await openDetail();
    const history = within(detail).getByTestId('prewarehouse-instock-move-history');
    expect(history).toHaveTextContent('移库记录（2）');
    const rows = within(history).getAllByTestId('prewarehouse-instock-move-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('2026-12-27 10:00');
    expect(rows[0]).toHaveTextContent('<b>操作人甲</b>');
    expect(rows[0]).toHaveTextContent('LOC-OLD-A、LOC-OLD-B → LOC-1');
    expect(rows[0]).toHaveTextContent(escapedNote);
    expect(rows[1]).toHaveTextContent('2026-12-28 11:30');
    expect(rows[1]).toHaveTextContent('操作人乙');
    expect(rows[1]).toHaveTextContent('LOC-1 → LOC-2');
    expect(rows[1]).toHaveTextContent('第二条');
    expect(history.querySelector('img')).toBeNull();
    expect(history.querySelector('b')).toBeNull();
    expect(within(history).queryAllByRole('button')).toHaveLength(0);
  });

  test('无移库记录显示空态且不把原 receipt 库位当当前库位', async () => {
    installServer();
    renderPage();
    await waitForListed();
    expect(screen.queryByTestId('prewarehouse-move-count')).toBeNull();
    const detail = await openDetail();
    expect(within(detail).getByTestId('prewarehouse-instock-move-history-empty'))
      .toHaveTextContent('暂无移库记录。');
    expect(within(detail).getByText('移库记录（0）')).toBeInTheDocument();
    expect(within(detail).queryAllByTestId('prewarehouse-instock-move-row')).toHaveLength(0);
    expect(detail).toHaveTextContent('LOC-OLD-A、LOC-OLD-B');
    const receipts = within(detail).getAllByTestId('prewarehouse-instock-receipt');
    expect(receipts[0]).toHaveTextContent('OLD-RECEIPT-1');
    expect(receipts[0]).toHaveTextContent('原始实收库位');
    expect(within(receipts[0]).queryByText('当前实际库位')).toBeNull();
  });
});

describe('F208 移库失败：本地文案、保留输入与入口门控', () => {
  test('409 SAME_LOCATION：本地提示、保留输入、刷新列表/汇总，不自动重放', async () => {
    installServer();
    renderPage();
    await waitForListed();
    const beforeList = listCalls().length;
    const beforeLocations = locationCalls().length;
    api.post.mockResolvedValueOnce(jsonResponse({ error: 'SAME_LOCATION' }, 409));
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-OLD-A', note: '保留的备注' });
    clickSubmit(dialog);
    expect(await screen.findByTestId('prewarehouse-move-error'))
      .toHaveTextContent('当前位置已是该库位。');
    expect(screen.queryByTestId('prewarehouse-move-success')).toBeNull();
    expect(screen.queryByRole('dialog', { name: '移库' })).toBe(dialog);
    expect(within(dialog).getByLabelText(/目标库位/)).toHaveValue('LOC-OLD-A');
    expect(within(dialog).getByLabelText(/备注/)).toHaveValue('保留的备注');
    await waitFor(() => {
      expect(listCalls().length).toBeGreaterThan(beforeList);
      expect(locationCalls().length).toBeGreaterThan(beforeLocations);
    });
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['409 NO_REMAINING_STOCK', 'NO_REMAINING_STOCK', 409, '本对象已无剩余库存，不能移库。'],
    ['404', 'prewarehouse_stock_move_not_found', 404, '库存对象不存在或当前不可移库'],
    ['500', 'internal', 500, '移库失败，请刷新后重试。'],
  ])('%s：本地提示且保留输入、不自动重放', async (_, code, status, expected) => {
    installServer();
    renderPage();
    await waitForListed();
    api.post.mockResolvedValueOnce(jsonResponse({ error: code, message: 'SERVER-TEXT' }, status));
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-X', note: '保留输入' });
    clickSubmit(dialog);
    expect(await screen.findByTestId('prewarehouse-move-error')).toHaveTextContent(expected);
    expect(screen.getByTestId('prewarehouse-move-error')).not.toHaveTextContent('SERVER-TEXT');
    expect(within(dialog).getByLabelText(/目标库位/)).toHaveValue('LOC-X');
    expect(within(dialog).getByLabelText(/备注/)).toHaveValue('保留输入');
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['to_location', '目标库位不符合要求'],
    ['note', '备注不符合要求'],
  ])('422 field=%s：错误显示在对应字段，不回显服务端 message', async (field, expected) => {
    installServer();
    renderPage();
    await waitForListed();
    api.post.mockResolvedValueOnce(jsonResponse({
      error: 'prewarehouse_stock_move_invalid',
      message: 'SERVER-TEXT',
      field,
    }, 422));
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-BAD', note: '备注' });
    clickSubmit(dialog);
    expect(await within(dialog).findByText(new RegExp(expected))).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('SERVER-TEXT');
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  test('422 field=body：显示通用本地校验提示且保留输入', async () => {
    installServer();
    renderPage();
    await waitForListed();
    api.post.mockResolvedValueOnce(jsonResponse({
      error: 'prewarehouse_stock_move_invalid',
      message: 'SERVER-TEXT',
      field: 'body',
    }, 422));
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-BAD', note: '备注' });
    clickSubmit(dialog);
    expect(await screen.findByTestId('prewarehouse-move-error'))
      .toHaveTextContent('移库信息不符合要求，请检查后重试。');
    expect(dialog).not.toHaveTextContent('SERVER-TEXT');
    expect(within(dialog).getByLabelText(/目标库位/)).toHaveValue('LOC-BAD');
  });

  test('网络失败保留输入，不自动重试；手动再次提交成功', async () => {
    installServer();
    renderPage();
    await waitForListed();
    api.post.mockRejectedValueOnce(new Error('network down'));
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-RETRY', note: '重试备注' });
    clickSubmit(dialog);
    expect(await screen.findByTestId('prewarehouse-move-error'))
      .toHaveTextContent('移库失败，请检查网络后重试；已保留输入。');
    expect(within(dialog).getByLabelText(/目标库位/)).toHaveValue('LOC-RETRY');
    expect(within(dialog).getByLabelText(/备注/)).toHaveValue('重试备注');
    expect(api.post).toHaveBeenCalledTimes(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    clickSubmit(dialog);
    expect(await screen.findByTestId('prewarehouse-move-success'))
      .toHaveTextContent('已移库：LOC-OLD-A、LOC-OLD-B → LOC-RETRY，操作人：mover1');
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[1][1]).toEqual({
      to_location: 'LOC-RETRY',
      note: '重试备注',
    });
  });

  test.each([401, 403])('%s：关闭浮窗并禁用写入口，提示本地权限文案', async (status) => {
    installServer();
    renderPage();
    await waitForListed();
    api.post.mockResolvedValueOnce(jsonResponse({ error: 'forbidden' }, status));
    const dialog = await openRowMove();
    fillMove(dialog, { location: 'LOC-X' });
    clickSubmit(dialog);
    expect(await screen.findByTestId('prewarehouse-move-access-error'))
      .toHaveTextContent('移库入口已关闭');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '移库' })).toBeNull());
    expect(screen.queryByTestId('prewarehouse-row-move')).toBeNull();
    expect(screen.getByText('H-208')).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('prewarehouse-move-success')).toBeNull();
  });

  test('403 从详情发起：详情移库入口也被禁用', async () => {
    installServer();
    renderPage();
    await waitForListed();
    const detail = await openDetail();
    api.post.mockResolvedValueOnce(jsonResponse({ error: 'forbidden' }, 403));
    const moveDialog = await openDetailMove();
    fillMove(moveDialog, { location: 'LOC-X' });
    clickSubmit(moveDialog);
    expect(await screen.findByTestId('prewarehouse-move-access-error')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '移库' })).toBeNull());
    expect(within(detail).queryByTestId('prewarehouse-detail-move')).toBeNull();
    expect(within(detail).getByRole('button', { name: '关闭' })).toBeInTheDocument();
  });
});

describe('F208 切仓、迟到响应与英文', () => {
  test('切仓卸载旧移库浮窗；旧仓迟到 201 不写回新仓、不弹成功提示、不触发额外重取', async () => {
    const server = installServer();
    const view = renderPage();
    await waitForListed('H-208');
    const pending = deferred();
    api.post.mockImplementationOnce(() => pending.promise);
    const dialog = await openRowMove('H-208');
    fillMove(dialog, { location: 'LOC-LATE' });
    clickSubmit(dialog);
    expect(api.post).toHaveBeenCalledTimes(1);

    runtime.warehouseId = 2;
    view.rerender(pageTree());
    await screen.findByText('H-209');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '移库' })).toBeNull());
    expect(screen.queryByTestId('prewarehouse-move-success')).toBeNull();
    expect(screen.queryByText('H-208')).toBeNull();
    const beforeList = listCalls(2).length;
    const beforeLocations = locationCalls(2).length;
    const lateMove = makeMove({
      move_id: 'move-late',
      object_id: OBJECT_ID,
      warehouse_id: 1,
      from_locations: OLD_LOCATIONS,
      to_location: 'LOC-LATE',
      moved_by: 'late-operator',
      moved_at: '2026-12-28T13:00:00',
    });
    await act(async () => {
      pending.resolve(jsonResponse({ move: lateMove, object: { object: {} } }, 201));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByTestId('prewarehouse-move-success')).toBeNull();
    expect(screen.getByText('H-209')).toBeInTheDocument();
    expect(rowFor('H-209')).toHaveTextContent('W2-LOC');
    expect(screen.queryByText('LOC-LATE')).toBeNull();
    expect(listCalls(2).length).toBe(beforeList);
    expect(locationCalls(2).length).toBe(beforeLocations);
    expect(server.records.get(OBJECT_ID_2).object.actual_storage_locations).toEqual(['W2-LOC']);
    view.unmount();
  });

  test('英文界面：移库按钮/浮窗/校验/历史同步', async () => {
    await changeLocale('en');
    installServer({ moves: [makeMove({
      move_id: 'move-en',
      from_locations: ['LOC-EN-OLD'],
      to_location: 'LOC-EN-NEW',
      note: 'moved note',
      moved_by: 'operator-en',
      moved_at: '2026-12-27T10:00:00',
    })] });
    renderPage();
    await waitForListed();
    expect(screen.getByTestId('prewarehouse-move-count')).toHaveTextContent('Move history: 1');
    const detail = await openDetail('H-208', 'View details', 'In-stock object details');
    expect(within(detail).getByText('Move history (1)')).toBeInTheDocument();
    expect(within(detail).getAllByText('Original receipt location').length).toBeGreaterThan(0);
    const dialog = await openDetailMove('Move stock');
    expect(within(dialog).getByText('Move stock')).toBeInTheDocument();
    expect(within(dialog).getByText(/Move the whole stock object/)).toBeInTheDocument();
    clickSubmit(dialog);
    expect(await within(dialog).findByText('Target location is required.')).toBeInTheDocument();
    expect(within(dialog).getByText('Cancel')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });
});

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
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

import { api } from '../api.js';
import ShipyardInboundExceptions from '../pages/ShipyardInboundExceptions.jsx';

const LIST_BASE = '/shipyard/inbound/exceptions?warehouse_id=1&limit=200';
const OPEN_URL = `${LIST_BASE}&status=OPEN`;
const UNQUALIFIED_ID = '11111111-1111-1111-1111-111111111111';
const NO_TICKET_ID = '22222222-2222-2222-2222-222222222222';
const PROCESSED_ID = '33333333-3333-3333-3333-333333333333';
const UNQUALIFIED_DETAIL = `/shipyard/inbound/exceptions/${UNQUALIFIED_ID}`;
const UNQUALIFIED_PROCESS = `/shipyard/inbound/exceptions/${UNQUALIFIED_ID}/process`;
const NO_TICKET_DETAIL = `/shipyard/inbound/exceptions/${NO_TICKET_ID}`;
const NO_TICKET_PROCESS = `/shipyard/inbound/exceptions/${NO_TICKET_ID}/process`;
const NO_TICKET_CLAIM_TARGETS = `/shipyard/inbound/exceptions/${NO_TICKET_ID}/claim-targets`;
const CLAIM_TARGET_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(error, status = 500) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve({ error }),
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeException(overrides = {}) {
  return {
    exception_id: UNQUALIFIED_ID,
    batch_id: '44444444-4444-4444-4444-444444444444',
    warehouse_id: 1,
    exception_type: 'UNQUALIFIED',
    status: 'OPEN',
    ticket_id: '55555555-5555-5555-5555-555555555555',
    ticket_no: 'T-111-001',
    manifest_id: '66666666-6666-6666-6666-666666666666',
    manifest_no: 'IN-111-001',
    ship_no: 'H111',
    engineering_no: 'E111',
    production_drawing_no: 'D-111',
    manufacturer_name: '船厂A',
    material_code: 'MAT-111',
    item_name: '舷梯支架',
    item_spec: 'S-111',
    expected_tag_suffixes: ['1-1'],
    batch_source: 'MANIFEST',
    delivery_note_no: 'DN-111',
    arrival_date: '2026-12-18',
    scan_pallet_id: '77777777-7777-7777-7777-777777777777',
    scan_status: 'SCANNED',
    no_ticket_group_id: null,
    tag_suffix: '1-1',
    actual_quantity: 2,
    quantity: '2.000',
    quality_status: 'UNQUALIFIED',
    location_bin_id: 10,
    location_path: 'A区 / A-01',
    handling_method: null,
    allowed_handling_methods: ['QUARANTINE', 'RETURN', 'SCRAP', 'RECHECK_QUALIFIED'],
    note: null,
    created_by: 'receiver',
    created_at: '2026-12-18T09:00:00',
    processed_by: null,
    processed_at: null,
    updated_at: '2026-12-18T09:00:00',
    photo_id: 'photo-1',
    photo_url: '/api/shipyard/photos/photo-1',
    photo_file_name: 'label.png',
    ...overrides,
  };
}

const OPEN_UNQUALIFIED = makeException();
const OPEN_NO_TICKET = makeException({
  exception_id: NO_TICKET_ID,
  exception_type: 'NO_TICKET',
  ticket_id: null,
  ticket_no: null,
  manifest_id: null,
  manifest_no: null,
  ship_no: null,
  engineering_no: null,
  production_drawing_no: null,
  manufacturer_name: null,
  material_code: null,
  item_name: null,
  item_spec: null,
  expected_tag_suffixes: [],
  batch_source: 'NO_TICKET',
  scan_pallet_id: '88888888-8888-8888-8888-888888888888',
  no_ticket_group_id: '44444444-4444-4444-4444-444444444444',
  tag_suffix: '9-1',
  actual_quantity: 1,
  quantity: '1.000',
  quality_status: 'QUALIFIED',
  location_path: 'B区 / B-02',
  allowed_handling_methods: ['RETURN', 'SCRAP', 'CLAIM_NO_TICKET'],
  note: '无票待认领',
  photo_id: null,
  photo_url: null,
  photo_file_name: null,
});
const OPEN_OVER = makeException({
  exception_id: '99999999-9999-9999-9999-999999999999',
  exception_type: 'OVER',
  allowed_handling_methods: ['RETURN', 'SCRAP', 'ACCEPT_OVER'],
});
const PROCESSED_OVER = makeException({
  exception_id: PROCESSED_ID,
  exception_type: 'OVER',
  status: 'PROCESSED',
  handling_method: 'RETURN',
  note: '超收部分退回',
  processed_by: 'manager',
  processed_at: '2026-12-18T10:00:00',
  allowed_handling_methods: ['RETURN', 'SCRAP', 'ACCEPT_OVER'],
  photo_id: null,
  photo_url: null,
  photo_file_name: null,
});

const CLAIM_TARGET = {
  ticket_id: CLAIM_TARGET_ID,
  ticket_no: 'T-113-001',
  manifest_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  manifest_no: 'IN-113-001',
  warehouse_id: 1,
  manufacturer_name: '船厂B',
  ship_no: 'H113',
  engineering_no: 'E113',
  production_drawing_no: 'D-113',
  material_code: 'MAT-113',
  item_name: '甲板支架',
  item_spec: 'S-113',
  declared_quantity: '10.000',
  received_quantity: '4.000',
  on_hand_quantity: '4.000',
  shortage_quantity: '6.000',
  status: 'PARTIAL',
  shortage_status: 'OPEN',
  assigned_bin_id: 10,
  zone_code: 'B',
  bin_code: 'B-02',
  location_path: 'B区 / B-02',
  expected_tag_suffixes: ['2-1'],
  existing_tag_suffixes: ['2-1'],
};

function processedUnqualified() {
  return makeException({
    status: 'PROCESSED',
    handling_method: 'RETURN',
    note: '外观破损，退回供应商',
    processed_by: 'manager',
    processed_at: '2026-12-18T11:00:00',
    updated_at: '2026-12-18T11:00:00',
  });
}

let processed = false;
let noTicketProcessed = false;
let processMode = 'ok';
let claimMode = 'ok';
let listMode = 'ok';
let listFailureCount = 0;

function listPayload(url) {
  const search = url.split('?')[1] || '';
  const params = new URLSearchParams(search);
  const status = params.get('status');
  const type = params.get('exception_type');
  let items;
  if (status === 'PROCESSED') {
    items = [PROCESSED_OVER];
  } else if (status === 'OPEN') {
    items = processed ? [OPEN_NO_TICKET] : [OPEN_UNQUALIFIED, OPEN_OVER, OPEN_NO_TICKET];
  } else {
    items = processed
      ? [PROCESSED_OVER, OPEN_OVER, OPEN_NO_TICKET]
      : [OPEN_UNQUALIFIED, OPEN_OVER, OPEN_NO_TICKET, PROCESSED_OVER];
  }
  if (type) items = items.filter((item) => item.exception_type === type);
  return { items, total: items.length, limit: 200, offset: 0 };
}

function setupApi() {
  processed = false;
  noTicketProcessed = false;
  processMode = 'ok';
  claimMode = 'ok';
  listMode = 'ok';
  listFailureCount = 0;

  api.get.mockReset();
  api.post.mockReset();
  api.put.mockReset();
  api.patch.mockReset();
  api.delete.mockReset();

  api.get.mockImplementation((url) => {
    if (url.startsWith('/shipyard/inbound/exceptions?')) {
      if (listMode === 'unauthorized') return errorJson('role_forbidden', 403);
      if (listMode === 'failure' && listFailureCount === 0) {
        listFailureCount += 1;
        return errorJson('internal_error', 500);
      }
      return okJson(listPayload(url));
    }
    if (url === UNQUALIFIED_DETAIL) {
      return okJson(processed ? processedUnqualified() : OPEN_UNQUALIFIED);
    }
    if (url === NO_TICKET_DETAIL) {
      return okJson(noTicketProcessed
        ? {
          ...OPEN_NO_TICKET,
          status: 'PROCESSED',
          handling_method: 'CLAIM_NO_TICKET',
          note: '无票认领到 T-113-001',
          processed_by: 'manager',
          processed_at: '2026-12-18T12:00:00',
        }
        : OPEN_NO_TICKET);
    }
    if (url === NO_TICKET_CLAIM_TARGETS) {
      if (claimMode === 'failure') return errorJson('internal_error', 500);
      if (claimMode === 'empty') {
        return okJson({
          exception_id: NO_TICKET_ID,
          warehouse_id: 1,
          bin_id: 10,
          tag_suffix: '9-1',
          items: [],
          total: 0,
        });
      }
      if (claimMode === 'noBin') {
        return okJson({
          exception_id: NO_TICKET_ID,
          warehouse_id: 1,
          bin_id: null,
          tag_suffix: '9-1',
          items: [],
          total: 0,
        });
      }
      return okJson({
        exception_id: NO_TICKET_ID,
        warehouse_id: 1,
        bin_id: 10,
        tag_suffix: '9-1',
        items: [CLAIM_TARGET],
        total: 1,
      });
    }
    if (url === `/shipyard/inbound/exceptions/${PROCESSED_ID}`) {
      return okJson(PROCESSED_OVER);
    }
    if (url === `/shipyard/inbound/exceptions/${OPEN_OVER.exception_id}`) {
      return okJson(OPEN_OVER);
    }
    return errorJson('unexpected', 500);
  });

  api.post.mockImplementation((url, body) => {
    if (url === NO_TICKET_PROCESS) {
      noTicketProcessed = true;
      return okJson({
        ...OPEN_NO_TICKET,
        status: 'PROCESSED',
        handling_method: body.handling_method,
        note: body.note,
        processed_by: 'manager',
        processed_at: '2026-12-18T12:00:00',
      });
    }
    if (url === `/shipyard/inbound/exceptions/${OPEN_OVER.exception_id}/process`) {
      return okJson({
        ...OPEN_OVER,
        status: 'PROCESSED',
        handling_method: body.handling_method,
        note: body.note,
        processed_by: 'manager',
        processed_at: '2026-12-18T12:00:00',
      });
    }
    if (url !== UNQUALIFIED_PROCESS) return errorJson('unexpected', 500);
    if (processMode === 'conflict') {
      processed = true;
      return errorJson('inbound_exception_state_conflict', 409);
    }
    if (processMode === 'failure') return errorJson('internal_error', 500);
    processed = true;
    return okJson({
      ...processedUnqualified(),
      handling_method: body.handling_method,
      note: body.note,
    });
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ShipyardInboundExceptions />
    </MemoryRouter>,
  );
}

async function openRow(exceptionId) {
  const row = await screen.findByTestId(`inbound-exception-row-${exceptionId}`);
  fireEvent.click(row);
  const dialog = await screen.findByRole('dialog', { name: '入库异常详情' });
  await within(dialog).findByTestId('inbound-exception-detail');
  return dialog;
}

async function openProcessFor(exceptionId, typeLabel) {
  const detail = await openRow(exceptionId);
  fireEvent.click(within(detail).getByTestId('inbound-exception-process-open'));
  const processDialog = await screen.findByRole('dialog', {
    name: `处置入库异常 · ${typeLabel}`,
  });
  return { detail, processDialog };
}

async function closeProcessAndDetail(processDialog) {
  fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-cancel'));
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: /^处置入库异常/ })).toBeNull();
  });
  fireEvent.click(
    within(screen.getByRole('dialog', { name: '入库异常详情' }))
      .getByRole('button', { name: '关闭', exact: true }),
  );
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: '入库异常详情' })).toBeNull();
  });
}

beforeEach(() => {
  authState.user = { role: 'ADMIN' };
  warehouseState.warehouseId = 1;
  setupApi();
});

describe('F111 入库异常列表与详情', () => {
  it('默认按待处理加载，显示特征、数量、库位与处理信息，无票不伪造票货', async () => {
    renderPage();

    expect(await screen.findByTestId('inbound-exceptions-page')).toBeInTheDocument();
    const row = await screen.findByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`);
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(OPEN_URL);
    });
    expect(row).toHaveTextContent('不合格');
    expect(row).toHaveTextContent('船厂A');
    expect(row).toHaveTextContent('H111');
    expect(row).toHaveTextContent('E111');
    expect(row).toHaveTextContent('D-111');
    expect(row).toHaveTextContent('MAT-111');
    expect(row).toHaveTextContent('舷梯支架');
    expect(row).toHaveTextContent('S-111');
    expect(row).toHaveTextContent('A区 / A-01');
    expect(row).toHaveTextContent('处理方式 —');
    expect(row).toHaveTextContent('处理时间 —');

    const noTicketRow = screen.getByTestId(`inbound-exception-row-${NO_TICKET_ID}`);
    expect(noTicketRow).toHaveTextContent('无票异常，票货特征为空。');
    expect(noTicketRow).toHaveTextContent('B区 / B-02');
    expect(within(noTicketRow).queryByText('船厂A')).toBeNull();
    expect(within(noTicketRow).queryByText('T-111-001')).toBeNull();

    const processedRow = screen.queryByTestId(`inbound-exception-row-${PROCESSED_ID}`);
    expect(processedRow).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('状态和类型筛选按 B110 参数加载，空结果给出空态', async () => {
    renderPage();
    await screen.findByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`);

    fireEvent.change(screen.getByTestId('inbound-exceptions-status-filter'), {
      target: { value: 'PROCESSED' },
    });
    await screen.findByTestId(`inbound-exception-row-${PROCESSED_ID}`);
    expect(api.get).toHaveBeenCalledWith(`${LIST_BASE}&status=PROCESSED`);

    fireEvent.change(screen.getByTestId('inbound-exceptions-type-filter'), {
      target: { value: 'OVER' },
    });
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(
        `${LIST_BASE}&status=PROCESSED&exception_type=OVER`,
      );
    });
    expect(screen.getByTestId(`inbound-exception-row-${PROCESSED_ID}`)).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('inbound-exceptions-status-filter'), {
      target: { value: 'ALL' },
    });
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(`${LIST_BASE}&exception_type=OVER`);
    });

    fireEvent.change(screen.getByTestId('inbound-exceptions-type-filter'), {
      target: { value: 'SHORTAGE' },
    });
    expect(await screen.findByTestId('inbound-exceptions-empty'))
      .toHaveTextContent('当前筛选下没有入库异常。');
  });

  it('列表失败可在范围内重试，错误不透传后端原文', async () => {
    listMode = 'failure';
    renderPage();

    const alert = await screen.findByTestId('inbound-exceptions-error');
    expect(alert).toHaveTextContent('异常列表加载失败');
    expect(alert).not.toHaveTextContent('internal_error');
    expect(screen.queryByTestId('inbound-exceptions-list')).toBeNull();

    fireEvent.click(screen.getByTestId('inbound-exceptions-retry'));
    const row = await screen.findByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`);
    expect(row).toBeInTheDocument();
    expect(within(screen.getByTestId('inbound-exceptions-list')).getAllByRole('button'))
      .toHaveLength(3);
  });

  it('点击行打开详情，展示特征、批次单据、扫描托盘照片与无票空特征', async () => {
    renderPage();
    const dialog = await openRow(UNQUALIFIED_ID);

    expect(within(dialog).getByText('入库异常详情')).toBeInTheDocument();
    expect(within(dialog).getByText('船厂A')).toBeInTheDocument();
    expect(within(dialog).getByText('H111')).toBeInTheDocument();
    expect(within(dialog).getByText('MAT-111')).toBeInTheDocument();
    expect(within(dialog).getByText('DN-111')).toBeInTheDocument();
    expect(within(dialog).getByText('IN-111-001')).toBeInTheDocument();
    expect(within(dialog).getByText('A区 / A-01')).toBeInTheDocument();
    expect(within(dialog).getByTestId('inbound-exception-photo'))
      .toHaveAttribute('src', '/api/shipyard/photos/photo-1');
    expect(within(dialog).getByText('无备注。')).toBeInTheDocument();
    expect(within(dialog).getByTestId('inbound-exception-process-open')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByTestId(`inbound-exception-row-${NO_TICKET_ID}`));
    const noTicketDialog = await screen.findByRole('dialog', { name: '入库异常详情' });
    await within(noTicketDialog).findByTestId('inbound-exception-detail');
    expect(within(noTicketDialog).getByText('无票异常，没有票货特征。')).toBeInTheDocument();
    expect(within(noTicketDialog).getByText('无扫描照片。')).toBeInTheDocument();
    expect(within(noTicketDialog).queryByTestId('inbound-exception-photo')).toBeNull();
  });

  it('已处理记录只读展示处置信息，不显示处置入口', async () => {
    renderPage();
    await screen.findByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`);
    fireEvent.change(screen.getByTestId('inbound-exceptions-status-filter'), {
      target: { value: 'PROCESSED' },
    });
    const dialog = await openRow(PROCESSED_ID);

    expect(within(dialog).getByText('异常已处理，仅可查看处置结果。')).toBeInTheDocument();
    expect(within(dialog).getByText('超收部分退回')).toBeInTheDocument();
    expect(within(dialog).getAllByText('manager').length).toBeGreaterThan(0);
    expect(within(dialog).queryByTestId('inbound-exception-process-open')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('VIEWER 可查看列表与详情但没有处置入口', async () => {
    authState.user = { role: 'VIEWER' };
    renderPage();
    const dialog = await openRow(UNQUALIFIED_ID);

    expect(within(dialog).getByText('当前账号只读，不能处置入库异常。')).toBeInTheDocument();
    expect(within(dialog).queryByTestId('inbound-exception-process-open')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('未选择仓库时提示并且不请求列表', async () => {
    warehouseState.warehouseId = null;
    renderPage();

    expect(await screen.findByTestId('inbound-exceptions-warehouse-required'))
      .toHaveTextContent('请先选择仓库。');
    expect(api.get).not.toHaveBeenCalled();
  });
});

describe('F111 异常处置', () => {
  it('处置前二次确认：只提供允许的方法，备注必填且不超过 500 码点', async () => {
    renderPage();
    const detail = await openRow(UNQUALIFIED_ID);
    fireEvent.click(within(detail).getByTestId('inbound-exception-process-open'));
    const processDialog = await screen.findByRole('dialog', { name: '处置入库异常 · 不合格' });

    const radios = within(processDialog).getAllByRole('radio');
    expect(radios).toHaveLength(4);
    expect(within(processDialog).getByRole('radio', { name: '隔离' })).toBeChecked();
    expect(within(processDialog).getByRole('radio', { name: '退回' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '废弃' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '复检转合格' })).toBeInTheDocument();
    expect(within(processDialog).queryByRole('radio', { name: '关闭缺件' })).toBeNull();

    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));
    expect(await within(processDialog).findByRole('alert'))
      .toHaveTextContent('请填写处置备注');
    expect(api.post).not.toHaveBeenCalled();

    const note = within(processDialog).getByTestId('inbound-exception-note');
    fireEvent.change(note, { target: { value: '件'.repeat(501) } });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));
    expect(await within(processDialog).findByRole('alert'))
      .toHaveTextContent('处置备注不能超过 500 个字符');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('提交处置成功后刷新列表与详情，并关闭确认浮窗', async () => {
    renderPage();
    const detail = await openRow(UNQUALIFIED_ID);
    fireEvent.click(within(detail).getByTestId('inbound-exception-process-open'));
    const processDialog = await screen.findByRole('dialog', { name: '处置入库异常 · 不合格' });

    fireEvent.click(within(processDialog).getByRole('radio', { name: '退回' }));
    fireEvent.change(within(processDialog).getByTestId('inbound-exception-note'), {
      target: { value: '外观破损，退回供应商' },
    });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(UNQUALIFIED_PROCESS, {
        handling_method: 'RETURN',
        note: '外观破损，退回供应商',
      });
    });
    expect(await screen.findByTestId('inbound-exceptions-notice'))
      .toHaveTextContent('入库异常已处置：退回。列表与详情已刷新。');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '处置入库异常 · 不合格' })).toBeNull();
    });
    const refreshedDetail = screen.getByRole('dialog', { name: '入库异常详情' });
    expect(await within(refreshedDetail).findByText('异常已处理，仅可查看处置结果。'))
      .toBeInTheDocument();
    expect(within(refreshedDetail).getByText('外观破损，退回供应商')).toBeInTheDocument();
    expect(within(refreshedDetail).queryByTestId('inbound-exception-process-open')).toBeNull();
    await waitFor(() => {
      expect(screen.queryByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`)).toBeNull();
    });
    expect(api.get.mock.calls.filter(([url]) => url === OPEN_URL).length).toBeGreaterThanOrEqual(2);
  });

  it('409 刷新列表与详情并提示状态已变化，保留确认浮窗与备注输入', async () => {
    processMode = 'conflict';
    renderPage();
    const detail = await openRow(UNQUALIFIED_ID);
    fireEvent.click(within(detail).getByTestId('inbound-exception-process-open'));
    const processDialog = await screen.findByRole('dialog', { name: '处置入库异常 · 不合格' });
    fireEvent.change(within(processDialog).getByTestId('inbound-exception-note'), {
      target: { value: '已由他人处理' },
    });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));

    expect(await within(processDialog).findByTestId('inbound-exception-process-error'))
      .toHaveTextContent('异常状态已变化');
    expect(within(processDialog).getByText('异常已不是待处理状态，处置表单已停用。'))
      .toBeInTheDocument();
    expect(within(processDialog).getByTestId('inbound-exception-note'))
      .toBeDisabled();
    expect(within(processDialog).getByTestId('inbound-exception-note'))
      .toHaveValue('已由他人处理');
    await waitFor(() => {
      expect(within(processDialog).queryByTestId('inbound-exception-process-submit'))
        .toBeNull();
    });
    expect(api.get.mock.calls.filter(([url]) => url === OPEN_URL).length).toBeGreaterThanOrEqual(2);
    expect(api.get.mock.calls.filter(([url]) => url === UNQUALIFIED_DETAIL).length)
      .toBeGreaterThanOrEqual(2);
    expect(screen.queryByTestId('inbound-exceptions-notice')).toBeNull();
  });

  it('普通失败保留弹窗与输入，不显示后端原文，也不触发刷新', async () => {
    processMode = 'failure';
    renderPage();
    const detail = await openRow(UNQUALIFIED_ID);
    fireEvent.click(within(detail).getByTestId('inbound-exception-process-open'));
    const processDialog = await screen.findByRole('dialog', { name: '处置入库异常 · 不合格' });
    fireEvent.change(within(processDialog).getByTestId('inbound-exception-note'), {
      target: { value: '退回处理' },
    });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));

    const alert = await within(processDialog).findByTestId('inbound-exception-process-error');
    expect(alert).toHaveTextContent('处置失败');
    expect(alert).not.toHaveTextContent('internal_error');
    expect(within(processDialog).getByTestId('inbound-exception-note'))
      .toHaveValue('退回处理');
    expect(within(processDialog).getByTestId('inbound-exception-process-submit'))
      .toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: '处置入库异常 · 不合格' })).toBeInTheDocument();
  });

  it('列表 403、详情 404 与网络错误均本地化展示', async () => {
    listMode = 'unauthorized';
    const first = renderPage();
    const forbidden = await screen.findByTestId('inbound-exceptions-error');
    expect(forbidden).toHaveTextContent('当前账号无权访问或处置入库异常');
    expect(forbidden).not.toHaveTextContent('role_forbidden');
    first.unmount();

    setupApi();
    api.get.mockImplementation((url) => {
      if (url.startsWith('/shipyard/inbound/exceptions?')) {
        return okJson({ items: [OPEN_UNQUALIFIED], total: 1, limit: 200, offset: 0 });
      }
      if (url === UNQUALIFIED_DETAIL) return errorJson('inbound_exception_not_found', 404);
      return errorJson('unexpected', 500);
    });
    const second = renderPage();
    const row = await screen.findByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`);
    fireEvent.click(row);
    const dialog = await screen.findByRole('dialog', { name: '入库异常详情' });
    expect(await within(dialog).findByText('异常不存在或已删除 → 刷新后重试。'))
      .toBeInTheDocument();
    second.unmount();

    setupApi();
    api.get.mockRejectedValue(new Error('network down'));
    renderPage();
    expect(await screen.findByTestId('inbound-exceptions-error'))
      .toHaveTextContent('异常列表加载失败');
  });
});

describe('F113 入库异常库存增加处置', () => {
  it('库存增加动作按异常类型展示，旧动作保留且不跨类型出现', async () => {
    renderPage();
    let { processDialog } = await openProcessFor(UNQUALIFIED_ID, '不合格');
    expect(within(processDialog).getByRole('radio', { name: '隔离' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '退回' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '废弃' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '复检转合格' })).toBeInTheDocument();
    expect(within(processDialog).queryByRole('radio', { name: '超收入库' })).toBeNull();
    expect(within(processDialog).queryByRole('radio', { name: '无票认领' })).toBeNull();
    fireEvent.click(within(processDialog).getByRole('radio', { name: '复检转合格' }));
    expect(within(processDialog).getByText('复检转合格将把扫描质量更新为合格、创建正式托盘并增加票货库存。'))
      .toBeInTheDocument();
    await closeProcessAndDetail(processDialog);

    ({ processDialog } = await openProcessFor(OPEN_OVER.exception_id, '超收'));
    expect(within(processDialog).getByRole('radio', { name: '退回' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '废弃' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '超收入库' })).toBeInTheDocument();
    expect(within(processDialog).queryByRole('radio', { name: '复检转合格' })).toBeNull();
    expect(within(processDialog).queryByRole('radio', { name: '无票认领' })).toBeNull();
    fireEvent.click(within(processDialog).getByRole('radio', { name: '超收入库' }));
    expect(within(processDialog).getByText(/可能使已收数量超过计划数量/)).toBeInTheDocument();
    await closeProcessAndDetail(processDialog);

    ({ processDialog } = await openProcessFor(NO_TICKET_ID, '无票'));
    expect(within(processDialog).getByRole('radio', { name: '退回' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '废弃' })).toBeInTheDocument();
    expect(within(processDialog).getByRole('radio', { name: '无票认领' })).toBeInTheDocument();
    expect(within(processDialog).queryByRole('radio', { name: '复检转合格' })).toBeNull();
    expect(within(processDialog).queryByRole('radio', { name: '超收入库' })).toBeNull();
    fireEvent.click(within(processDialog).getByRole('radio', { name: '无票认领' }));
    expect(await within(processDialog).findByTestId('inbound-exception-claim-targets'))
      .toBeInTheDocument();
    expect(within(processDialog).getByText(/请先手动选择目标票货/)).toBeInTheDocument();
  });

  it('无票认领必须手动选择目标票货，候选展示特征/库位/数量且提交携带 ticket_id', async () => {
    renderPage();
    const { processDialog } = await openProcessFor(NO_TICKET_ID, '无票');
    fireEvent.click(within(processDialog).getByRole('radio', { name: '无票认领' }));

    const target = await within(processDialog).findByTestId(
      `inbound-exception-claim-target-${CLAIM_TARGET_ID}`,
    );
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(NO_TICKET_CLAIM_TARGETS);
    });
    expect(target).toHaveTextContent('T-113-001');
    expect(target).toHaveTextContent('船厂B');
    expect(target).toHaveTextContent('H113');
    expect(target).toHaveTextContent('MAT-113');
    expect(target).toHaveTextContent('甲板支架');
    expect(target).toHaveTextContent('B区 / B-02');
    expect(target).toHaveTextContent('计划 10 · 已收 4 · 在库 4 · 缺口 6');
    const targetRadio = within(target).getByRole('radio');
    expect(targetRadio).not.toBeChecked();

    fireEvent.change(within(processDialog).getByTestId('inbound-exception-note'), {
      target: { value: '无票认领到 T-113-001' },
    });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));
    expect(await within(processDialog).findByRole('alert'))
      .toHaveTextContent('请选择目标票货');
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(targetRadio);
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(NO_TICKET_PROCESS, {
        handling_method: 'CLAIM_NO_TICKET',
        note: '无票认领到 T-113-001',
        ticket_id: CLAIM_TARGET_ID,
      });
    });
    expect(await screen.findByTestId('inbound-exceptions-notice'))
      .toHaveTextContent('入库异常已处置：无票认领');
    expect(await screen.findByText('异常已处理，仅可查看处置结果。'))
      .toBeInTheDocument();
  });

  it('无票认领候选空态、无实际库位与加载失败均可本地化处理并可重试', async () => {
    claimMode = 'empty';
    const first = renderPage();
    let { processDialog } = await openProcessFor(NO_TICKET_ID, '无票');
    fireEvent.click(within(processDialog).getByRole('radio', { name: '无票认领' }));
    expect(await within(processDialog).findByTestId('inbound-exception-claim-empty'))
      .toHaveTextContent('同仓同库位没有可接收的票货');
    first.unmount();

    setupApi();
    claimMode = 'noBin';
    const second = renderPage();
    ({ processDialog } = await openProcessFor(NO_TICKET_ID, '无票'));
    fireEvent.click(within(processDialog).getByRole('radio', { name: '无票认领' }));
    expect(await within(processDialog).findByTestId('inbound-exception-claim-empty'))
      .toHaveTextContent('该无票扫描没有实际库位');
    second.unmount();

    setupApi();
    claimMode = 'failure';
    renderPage();
    ({ processDialog } = await openProcessFor(NO_TICKET_ID, '无票'));
    fireEvent.click(within(processDialog).getByRole('radio', { name: '无票认领' }));
    const alert = await within(processDialog).findByTestId('inbound-exception-claim-error');
    expect(alert).toHaveTextContent('目标票货加载失败');
    expect(alert).not.toHaveTextContent('internal_error');

    claimMode = 'ok';
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-claim-retry'));
    expect(await within(processDialog).findByTestId(
      `inbound-exception-claim-target-${CLAIM_TARGET_ID}`,
    )).toBeInTheDocument();
  });

  it('复检转合格与超收入库按所选动作提交，不携带 ticket_id', async () => {
    const first = renderPage();
    let { processDialog } = await openProcessFor(UNQUALIFIED_ID, '不合格');
    fireEvent.click(within(processDialog).getByRole('radio', { name: '复检转合格' }));
    fireEvent.change(within(processDialog).getByTestId('inbound-exception-note'), {
      target: { value: '复检合格后入账' },
    });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(UNQUALIFIED_PROCESS, {
        handling_method: 'RECHECK_QUALIFIED',
        note: '复检合格后入账',
      });
    });
    first.unmount();

    setupApi();
    renderPage();
    ({ processDialog } = await openProcessFor(OPEN_OVER.exception_id, '超收'));
    fireEvent.click(within(processDialog).getByRole('radio', { name: '超收入库' }));
    fireEvent.change(within(processDialog).getByTestId('inbound-exception-note'), {
      target: { value: '超收部分入库' },
    });
    fireEvent.click(within(processDialog).getByTestId('inbound-exception-process-submit'));
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        `/shipyard/inbound/exceptions/${OPEN_OVER.exception_id}/process`,
        {
          handling_method: 'ACCEPT_OVER',
          note: '超收部分入库',
        },
      );
    });
  });

  it('缺件异常仍只显示关闭缺件，不出现库存增加动作', async () => {
    const shortage = makeException({
      exception_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      exception_type: 'SHORTAGE',
      allowed_handling_methods: ['CLOSE'],
      quality_status: null,
    });
    const shortageDetail = `/shipyard/inbound/exceptions/${shortage.exception_id}`;
    api.get.mockImplementation((url) => {
      if (url.startsWith('/shipyard/inbound/exceptions?')) {
        return okJson({ items: [shortage], total: 1, limit: 200, offset: 0 });
      }
      if (url === shortageDetail) return okJson(shortage);
      return errorJson('unexpected', 500);
    });
    renderPage();
    const { processDialog } = await openProcessFor(shortage.exception_id, '缺件');
    expect(within(processDialog).getAllByRole('radio')).toHaveLength(1);
    expect(within(processDialog).getByRole('radio', { name: '关闭缺件' })).toBeInTheDocument();
    expect(within(processDialog).queryByRole('radio', { name: '复检转合格' })).toBeNull();
    expect(within(processDialog).queryByRole('radio', { name: '超收入库' })).toBeNull();
    expect(within(processDialog).queryByRole('radio', { name: '无票认领' })).toBeNull();
  });
});

describe('F111 仓库切换与迟到响应', () => {
  it('切换仓库清理旧选择与旧数据，旧仓库迟到响应不覆盖新结果', async () => {
    const first = deferred();
    const calls = [];
    api.get.mockImplementation((url) => {
      calls.push(url);
      if (url.startsWith('/shipyard/inbound/exceptions?')) {
        if (url.includes('warehouse_id=1')) return first.promise;
        return okJson({
          items: [makeException({
            exception_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            warehouse_id: 2,
            tag_suffix: '2-2',
            location_path: 'B区 / B-02',
          })],
          total: 1,
          limit: 200,
          offset: 0,
        });
      }
      return errorJson('unexpected', 500);
    });

    const view = renderPage();
    await waitFor(() => expect(calls.some((url) => url.includes('warehouse_id=1'))).toBe(true));

    warehouseState.warehouseId = 2;
    view.rerender(
      <MemoryRouter>
        <ShipyardInboundExceptions />
      </MemoryRouter>,
    );
    const newRow = await screen.findByTestId(
      'inbound-exception-row-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    );
    expect(newRow).toHaveTextContent('B区 / B-02');

    first.resolve(okJson({
      items: [OPEN_UNQUALIFIED],
      total: 1,
      limit: 200,
      offset: 0,
    }));
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(screen.getByTestId(
      'inbound-exception-row-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    )).toBeInTheDocument();
    expect(screen.queryByTestId(`inbound-exception-row-${UNQUALIFIED_ID}`)).toBeNull();
  });
});

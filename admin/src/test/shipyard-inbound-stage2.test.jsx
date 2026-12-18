import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import ShipyardInboundStage2 from '../pages/ShipyardInboundStage2.jsx';

const BATCHES_URL = '/shipyard/inbound/receipt-batches?warehouse_id=1';
const MANIFESTS_URL = '/shipyard/inbound/manifests?warehouse_id=1&limit=200';
const BINS_URL = '/shipyard/inbound/receiving-bins?warehouse_id=1';
const BATCH_ID = '11111111-1111-1111-1111-111111111111';
const MANIFEST_ID = '22222222-2222-2222-2222-222222222222';
const TICKET_A = '33333333-3333-3333-3333-333333333333';
const TICKET_B = '44444444-4444-4444-4444-444444444444';
const DETAIL_URL = `/shipyard/inbound/receipt-batches/${BATCH_ID}`;
const CANDIDATES_URL = `/shipyard/inbound/receipt-batches/${BATCH_ID}/candidates`;
const FINALIZE_URL = `/shipyard/inbound/receipt-batches/${BATCH_ID}/finalize`;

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

const FEATURES = {
  manufacturer_name: '船厂A',
  ship_no: 'H104',
  engineering_no: 'E104',
  production_drawing_no: 'D-104',
  material_code: 'MAT-A',
  item_name: '舷梯支架',
  item_spec: 'S-1',
  batch_no: 'B-104',
};

const CANDIDATES = [
  {
    ticket_id: TICKET_A,
    ticket_no: 'T-104-001',
    ship_no: 'H104',
    engineering_no: 'E104',
    production_drawing_no: 'D-104',
    manufacturer_name: '船厂A',
    material_code: 'MAT-A',
    item_name: '舷梯支架',
    item_spec: 'S-1',
    declared_quantity: '6.000',
    received_quantity: '0.000',
    on_hand_quantity: '0.000',
    shortage_quantity: '6.000',
    expected_tag_suffixes: ['1-1'],
    status: 'EXPECTED',
    shortage_status: 'PENDING_REPORT',
    match_fields: ['ship_no', 'production_drawing_no', 'item_name'],
    match_score: 3,
    is_match: true,
  },
  {
    ticket_id: TICKET_B,
    ticket_no: 'T-104-002',
    ship_no: 'H104',
    engineering_no: 'E104',
    production_drawing_no: 'D-104',
    manufacturer_name: '船厂A',
    material_code: 'MAT-A',
    item_name: '舷梯支架',
    item_spec: 'S-1',
    declared_quantity: '6.000',
    received_quantity: '0.000',
    on_hand_quantity: '0.000',
    shortage_quantity: '6.000',
    expected_tag_suffixes: ['2-2'],
    status: 'EXPECTED',
    shortage_status: 'PENDING_REPORT',
    match_fields: ['ship_no', 'production_drawing_no', 'item_name'],
    match_score: 3,
    is_match: true,
  },
];

const BINS = [
  {
    bin_id: 10,
    bin_code: 'A-01',
    zone_code: 'A',
    zone_name: 'A区',
    is_active: true,
  },
];

function makeScan(overrides = {}) {
  return {
    scan_id: '55555555-5555-5555-5555-555555555555',
    batch_id: BATCH_ID,
    warehouse_id: 1,
    ticket_id: null,
    tag_suffix: '1-1',
    recognized: true,
    actual_quantity: 6,
    quality_status: 'QUALIFIED',
    quality_reason: null,
    quality_source: 'MANUAL',
    photo_id: 'photo-1',
    recognition_id: 'rec-1',
    recognition_status: 'MATCHED',
    recognition_fields: FEATURES,
    recognition_error: null,
    physical_bin_id: 10,
    physical_bin_code: 'A-01',
    physical_location_path: 'A区 / A-01',
    photo_url: '/api/shipyard/photos/photo-1',
    photo: {
      photo_id: 'photo-1',
      file_name: 'label.png',
      content_type: 'image/png',
      file_size: 100,
      url: '/api/shipyard/photos/photo-1',
    },
    allocation_type: null,
    assignment_status: 'UNASSIGNED',
    status: 'SCANNED',
    note: null,
    scanned_by: 'receiver',
    scanned_at: '2026-12-18T09:00:00',
    ...overrides,
  };
}

function makeBatch(overrides = {}) {
  return {
    batch_id: BATCH_ID,
    warehouse_id: 1,
    manifest_id: MANIFEST_ID,
    manifest_no: 'IN-104-001',
    source: 'MANIFEST',
    status: 'OPEN',
    delivery_note_no: 'DN-104',
    arrival_date: '2026-12-18',
    created_by: 'manager',
    created_at: '2026-12-18T08:00:00',
    scan_pallet_count: 2,
    finalized: false,
    finalized_at: null,
    finalized_by: null,
    ...overrides,
  };
}

const MANIFESTS = [
  {
    manifest_id: MANIFEST_ID,
    manifest_no: 'IN-104-001',
    source_file_name: '清单.xlsx',
    ship_nos: ['H104'],
    manufacturer_names: ['船厂A'],
  },
];

const SCAN_A = makeScan({
  scan_id: '55555555-5555-5555-5555-555555555551',
  tag_suffix: '1-1',
  actual_quantity: 6,
  allocation_type: 'NORMAL',
  ticket_id: TICKET_A,
  assignment_status: 'ASSIGNED',
});

const SCAN_B = makeScan({
  scan_id: '55555555-5555-5555-5555-555555555552',
  tag_suffix: '2-2',
  actual_quantity: 4,
  recognition_fields: { ...FEATURES, material_code: 'MAT-A', item_name: '舷梯支架' },
});

const RESULT = {
  batch: makeBatch({ status: 'FINALIZED', finalized: true, finalized_at: '2026-12-18T10:00:00', finalized_by: 'manager' }),
  tickets: [
    {
      ticket_id: TICKET_A,
      ticket_no: 'T-104-001',
      declared_quantity: '6.000',
      received_quantity: '6.000',
      on_hand_quantity: '6.000',
      shortage_quantity: '0.000',
      status: 'IN_STOCK',
      shortage_status: 'NONE',
      assigned_bin_id: 10,
      location_path: 'A区 / A-01',
    },
    {
      ticket_id: TICKET_B,
      ticket_no: 'T-104-002',
      declared_quantity: '6.000',
      received_quantity: '4.000',
      on_hand_quantity: '4.000',
      shortage_quantity: '2.000',
      status: 'PARTIAL',
      shortage_status: 'PENDING_REPORT',
      assigned_bin_id: 10,
      location_path: 'A区 / A-01',
    },
  ],
  pallets: [
    {
      pallet_id: 'pallet-1',
      ticket_id: TICKET_A,
      tag_suffix: '1-1',
      actual_quantity: 6,
      scan_pallet_id: '55555555-5555-5555-5555-555555555551',
      status: 'STORED',
      receipt_id: 'receipt-1',
      received_at: '2026-12-18T10:00:00',
      label_fields: {},
    },
    {
      pallet_id: 'pallet-2',
      ticket_id: TICKET_B,
      tag_suffix: '2-2',
      actual_quantity: 4,
      scan_pallet_id: '55555555-5555-5555-5555-555555555552',
      status: 'STORED',
      receipt_id: 'receipt-2',
      received_at: '2026-12-18T10:00:00',
      label_fields: {},
    },
  ],
  exceptions: [
    {
      exception_id: 'exception-shortage',
      exception_type: 'SHORTAGE',
      status: 'OPEN',
      ticket_id: TICKET_B,
      scan_pallet_id: null,
      no_ticket_group_id: null,
      tag_suffix: null,
      actual_quantity: null,
      quantity: '2.000',
      quality_status: null,
      location_bin_id: 10,
      location_path: 'A区 / A-01',
      note: null,
    },
    {
      exception_id: 'exception-unqualified',
      exception_type: 'UNQUALIFIED',
      status: 'OPEN',
      ticket_id: TICKET_A,
      scan_pallet_id: '55555555-5555-5555-5555-555555555553',
      no_ticket_group_id: null,
      tag_suffix: '3-3',
      actual_quantity: 2,
      quantity: '2',
      quality_status: 'UNQUALIFIED',
      location_bin_id: 10,
      location_path: 'A区 / A-01',
      note: null,
    },
    {
      exception_id: 'exception-over',
      exception_type: 'OVER',
      status: 'OPEN',
      ticket_id: TICKET_B,
      scan_pallet_id: '55555555-5555-5555-5555-555555555554',
      no_ticket_group_id: null,
      tag_suffix: '4-4',
      actual_quantity: 2,
      quantity: '2',
      quality_status: 'QUALIFIED',
      location_bin_id: 10,
      location_path: 'A区 / A-01',
      note: null,
    },
    {
      exception_id: 'exception-no-ticket',
      exception_type: 'NO_TICKET',
      status: 'OPEN',
      ticket_id: null,
      scan_pallet_id: '55555555-5555-5555-5555-555555555555',
      no_ticket_group_id: BATCH_ID,
      tag_suffix: '5-5',
      actual_quantity: 1,
      quantity: '1',
      quality_status: 'QUALIFIED',
      location_bin_id: 10,
      location_path: 'A区 / A-01',
      note: '无票待认领',
    },
  ],
  receipts: [
    {
      receipt_id: 'receipt-1',
      ticket_id: TICKET_A,
      previous_received_quantity: '0.000',
      received_quantity: '6.000',
      balance_after: '6.000',
      resulting_ticket_status: 'IN_STOCK',
      bin_id: 10,
      location_path: 'A区 / A-01',
      received_by: 'manager',
      received_at: '2026-12-18T10:00:00',
    },
    {
      receipt_id: 'receipt-2',
      ticket_id: TICKET_B,
      previous_received_quantity: '0.000',
      received_quantity: '4.000',
      balance_after: '4.000',
      resulting_ticket_status: 'PARTIAL',
      bin_id: 10,
      location_path: 'A区 / A-01',
      received_by: 'manager',
      received_at: '2026-12-18T10:00:00',
    },
  ],
};

function detailOf(scans, batchOverrides = {}) {
  const batch = makeBatch({ scan_pallet_count: scans.length, ...batchOverrides });
  return {
    batch: { ...batch, scan_pallets: scans },
    scan_pallets: scans,
  };
}

function installMocks({
  batches = [makeBatch()],
  manifests = MANIFESTS,
  bins = BINS,
  detail = detailOf([SCAN_A, SCAN_B]),
  candidates = CANDIDATES,
} = {}) {
  api.get.mockImplementation((url) => {
    if (url === BATCHES_URL) return okJson({ batches });
    if (url === MANIFESTS_URL) return okJson({ manifests });
    if (url === BINS_URL) return okJson({ bins });
    if (url === DETAIL_URL) return okJson(detail);
    if (url === CANDIDATES_URL) return okJson({
      batch_id: BATCH_ID,
      scan_id: null,
      candidates,
      total: candidates.length,
    });
    return okJson({});
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ShipyardInboundStage2 />
    </MemoryRouter>,
  );
}

async function openBatch() {
  const batchCard = await screen.findByTestId(`inbound-stage2-batch-${BATCH_ID}`);
  fireEvent.click(batchCard);
  await screen.findByTestId('inbound-stage2-scan-55555555-5555-5555-5555-555555555551');
}

beforeEach(() => {
  authState.user = { role: 'ADMIN' };
  warehouseState.warehouseId = 1;
  api.get.mockReset();
  api.post.mockReset();
  api.put.mockReset();
  api.patch.mockReset();
  api.delete.mockReset();
});

describe('F104 入库分配/确认（阶段 2）', () => {
  it('加载批次与详情：按特征显示、候选同特征别名不合并、照片/OCR库位可追溯且只读加载不发写请求', async () => {
    installMocks();
    renderPage();

    const batchCard = await screen.findByTestId(`inbound-stage2-batch-${BATCH_ID}`);
    expect(batchCard).toHaveTextContent('H104 · 船厂A');
    expect(batchCard).toHaveTextContent('清单批次');
    expect(batchCard).toHaveTextContent('清单 IN-104-001');
    expect(batchCard).toHaveTextContent('到货：2026-12-18');
    expect(batchCard).toHaveTextContent('2 托');
    expect(batchCard).toHaveTextContent('待处理');

    fireEvent.click(batchCard);
    const card = await screen.findByTestId(
      'inbound-stage2-scan-55555555-5555-5555-5555-555555555551',
    );
    expect(card).toHaveTextContent('舷梯支架 / S-1');
    expect(card).toHaveTextContent('OCR 后缀 1-1');
    expect(card).toHaveTextContent('实际件数：6');
    expect(card).toHaveTextContent('当前库位：A区 / A-01');
    expect(card).toHaveTextContent('票号');
    expect(card).toHaveTextContent('T-104-001');
    expect(card).toHaveTextContent('物料编码');
    expect(card).toHaveTextContent('MAT-A');
    expect(card).toHaveTextContent('批次');
    expect(card).toHaveTextContent('B-104');
    const photo = within(card).getByRole('link', { name: /查看照片/ });
    expect(photo).toHaveAttribute('href', '/api/shipyard/photos/photo-1');
    expect(within(card).getByRole('img')).toHaveAttribute('src', '/api/shipyard/photos/photo-1');

    const radios = within(card).getAllByRole('radio');
    expect(radios).toHaveLength(2);
    expect(radios[0]).toBeChecked();
    expect(radios[1]).not.toBeChecked();
    expect(card).toHaveTextContent('同特征 1');
    expect(card).toHaveTextContent('同特征 2');
    expect(card).toHaveTextContent('T-104-002');
    expect(card).toHaveTextContent('匹配 3 项');
    expect(card).toHaveTextContent('计划 6');
    expect(card).toHaveTextContent('缺件 6');

    const second = screen.getByTestId(
      'inbound-stage2-scan-55555555-5555-5555-5555-555555555552',
    );
    expect(second).toHaveTextContent('未分类');
    expect(within(second).getByLabelText('分类')).toHaveValue('');
    expect(screen.getByTestId('inbound-stage2-finalize-open')).toBeDisabled();
    expect(screen.getByTestId('inbound-stage2-finalize-blocked')).toHaveTextContent(
      '存在未分类托盘',
    );
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('分配保存：实际件数修改必须填写原因；保存后更新详情并启用最终入账', async () => {
    const updated = makeScan({
      scan_id: SCAN_B.scan_id,
      tag_suffix: '2-2',
      actual_quantity: 5,
      allocation_type: 'NORMAL',
      ticket_id: TICKET_B,
      assignment_status: 'ASSIGNED',
    });
    api.put.mockImplementation((url, body) => {
      expect(url).toBe(
        `/shipyard/inbound/receipt-batches/${BATCH_ID}/scan-pallets/${SCAN_B.scan_id}/assignment`,
      );
      expect(body).toEqual({
        allocation_type: 'NORMAL',
        ticket_id: TICKET_B,
        quality_status: 'QUALIFIED',
        quality_reason: null,
        actual_quantity: 5,
        physical_bin_id: 10,
        note: null,
        change_reason: '复核修正',
      });
      return okJson({ scan_pallet: updated });
    });
    installMocks();
    renderPage();
    await openBatch();

    const second = screen.getByTestId(`inbound-stage2-scan-${SCAN_B.scan_id}`);
    fireEvent.change(within(second).getByLabelText('分类'), {
      target: { value: 'NORMAL' },
    });
    const radios = within(second).getAllByRole('radio');
    fireEvent.click(radios[1]);
    fireEvent.change(within(second).getByLabelText('实际件数'), {
      target: { value: '5' },
    });
    fireEvent.click(within(second).getByRole('button', { name: '保存归属与分类' }));

    expect(within(second).getByRole('alert')).toHaveTextContent(
      '修改实际件数时请填写修改原因 → 补充原因后再保存。',
    );
    expect(api.put).not.toHaveBeenCalled();

    fireEvent.change(within(second).getByLabelText('修改原因'), {
      target: { value: '复核修正' },
    });
    fireEvent.click(within(second).getByRole('button', { name: '保存归属与分类' }));

    await waitFor(() => {
      expect(api.put).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText('托盘 2-2 的归属与分类已保存。'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('inbound-stage2-finalize-open')).toBeEnabled();
    expect(screen.queryByTestId('inbound-stage2-finalize-blocked')).toBeNull();
  });

  it('最终入账：提交前展示票货/托盘/异常/缺件/超收/无票并二次确认，入账后只读显示结果', async () => {
    const scans = [
      makeScan({
        scan_id: '55555555-5555-5555-5555-555555555551',
        tag_suffix: '1-1',
        actual_quantity: 6,
        allocation_type: 'NORMAL',
        ticket_id: TICKET_A,
      }),
      makeScan({
        scan_id: '55555555-5555-5555-5555-555555555552',
        tag_suffix: '2-2',
        actual_quantity: 4,
        allocation_type: 'NORMAL',
        ticket_id: TICKET_B,
      }),
      makeScan({
        scan_id: '55555555-5555-5555-5555-555555555553',
        tag_suffix: '3-3',
        actual_quantity: 2,
        allocation_type: 'NORMAL',
        ticket_id: TICKET_A,
        quality_status: 'UNQUALIFIED',
        quality_reason: '变形',
      }),
      makeScan({
        scan_id: '55555555-5555-5555-5555-555555555554',
        tag_suffix: '4-4',
        actual_quantity: 2,
        allocation_type: 'OVER',
        ticket_id: TICKET_B,
      }),
      makeScan({
        scan_id: '55555555-5555-5555-5555-555555555555',
        tag_suffix: '5-5',
        actual_quantity: 1,
        allocation_type: 'NO_TICKET',
      }),
    ];
    installMocks({ detail: detailOf(scans) });
    api.post.mockImplementation((url, body) => {
      expect(url).toBe(FINALIZE_URL);
      expect(body).toEqual({});
      return okJson(RESULT);
    });
    renderPage();
    await openBatch();

    expect(screen.getByTestId('inbound-stage2-finalize-open')).toBeEnabled();
    fireEvent.click(screen.getByTestId('inbound-stage2-finalize-open'));
    const modal = await screen.findByRole('dialog');
    expect(within(modal).getByRole('heading', { name: '确认最终入账' })).toBeInTheDocument();
    const preview = within(modal).getByTestId('inbound-stage2-preview');
    expect(preview).toHaveTextContent('扫描托盘合计 5');
    expect(preview).toHaveTextContent('合格 2 托 / 10 件');
    expect(preview).toHaveTextContent('异常 3 托');
    expect(preview).toHaveTextContent('本批票货（2）');
    expect(preview).toHaveTextContent('T-104-001');
    expect(preview).toHaveTextContent('T-104-002');
    expect(preview).toHaveTextContent('本批托盘');
    expect(preview).toHaveTextContent('不合格（1）');
    expect(preview).toHaveTextContent('超收（1）');
    expect(preview).toHaveTextContent('无票（1）');
    expect(preview).toHaveTextContent('缺件（1）');
    expect(preview).toHaveTextContent('预计缺件 2');
    expect(api.post).not.toHaveBeenCalled();

    fireEvent.click(within(modal).getByTestId('inbound-stage2-finalize-confirm'));

    const result = await screen.findByTestId('inbound-stage2-result');
    expect(screen.getByText('批次已最终入账。')).toBeInTheDocument();
    expect(result).toHaveTextContent('票货 2 · 托盘 2 · 异常单 4 · 收据 2');
    expect(result).toHaveTextContent('票货结果（2）');
    expect(result).toHaveTextContent('合格托盘入账（2）');
    expect(result).toHaveTextContent('异常单（2）');
    expect(result).toHaveTextContent('缺件（1）');
    expect(result).toHaveTextContent('无票（1）');
    expect(result).toHaveTextContent('超收');
    expect(result).toHaveTextContent('不合格');
    expect(result).toHaveTextContent('T-104-002');
    expect(result).toHaveTextContent('无票待认领');
    expect(result).toHaveTextContent('已入库');
    expect(screen.queryByTestId(`inbound-stage2-save-${scans[0].scan_id}`)).toBeNull();
    expect(screen.queryByTestId('inbound-stage2-finalize-open')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('已最终入账的批次直接只读显示结果，不显示保存/入账写入口', async () => {
    const scans = [SCAN_A, SCAN_B];
    installMocks({
      batches: [makeBatch({ status: 'FINALIZED', finalized: true })],
      detail: {
        batch: {
          ...makeBatch({ status: 'FINALIZED', finalized: true }),
          finalization_result: RESULT,
        },
        scan_pallets: scans,
      },
    });
    renderPage();
    await screen.findByTestId(`inbound-stage2-batch-${BATCH_ID}`);
    fireEvent.click(screen.getByTestId(`inbound-stage2-batch-${BATCH_ID}`));

    const result = await screen.findByTestId('inbound-stage2-result');
    expect(result).toHaveTextContent('票货 2 · 托盘 2 · 异常单 4 · 收据 2');
    expect(screen.queryByTestId('inbound-stage2-finalize-open')).toBeNull();
    expect(screen.queryByTestId(`inbound-stage2-save-${SCAN_A.scan_id}`)).toBeNull();
    expect(screen.getByTestId('inbound-stage2-batch-' + BATCH_ID)).toHaveTextContent(
      '已最终入账',
    );
  });

  it('只读角色不显示写入口', async () => {
    authState.user = { role: 'VIEWER', allowed_pages: ['inbound'] };
    installMocks();
    renderPage();
    await openBatch();

    expect(
      screen.getAllByText('当前角色只读，不能修改阶段 2。').length,
    ).toBeGreaterThan(0);
    expect(screen.queryByTestId('inbound-stage2-finalize-open')).toBeNull();
    expect(screen.queryByTestId(`inbound-stage2-save-${SCAN_A.scan_id}`)).toBeNull();
    expect(screen.queryByTestId(`inbound-stage2-save-${SCAN_B.scan_id}`)).toBeNull();
  });

  it('错误本地化：保存/最终入账冲突映射为中文提示', async () => {
    const assignedB = {
      ...SCAN_B,
      allocation_type: 'NORMAL',
      ticket_id: TICKET_B,
      assignment_status: 'ASSIGNED',
    };
    installMocks({ detail: detailOf([SCAN_A, assignedB]) });
    renderPage();
    await openBatch();

    const first = screen.getByTestId(`inbound-stage2-scan-${SCAN_A.scan_id}`);
    api.put.mockImplementationOnce(() => errorJson('inbound_scan_state_conflict', 409));
    fireEvent.click(within(first).getByRole('button', { name: '保存归属与分类' }));
    expect(await within(first).findByRole('alert')).toHaveTextContent(
      '扫描托盘状态已变化，不能修改 → 刷新后重试。',
    );

    api.post.mockImplementationOnce(() => errorJson('inbound_batch_finalized', 409));
    fireEvent.click(screen.getByTestId('inbound-stage2-finalize-open'));
    const modal = await screen.findByRole('dialog');
    fireEvent.click(within(modal).getByTestId('inbound-stage2-finalize-confirm'));
    expect(await within(modal).findByRole('alert')).toHaveTextContent(
      '批次已最终入账，不能修改 → 刷新查看结果。',
    );
    expect(within(modal).getByTestId('inbound-stage2-preview')).toBeInTheDocument();
  });

  it('列表加载失败与重试、详情加载失败与重试', async () => {
    let batchAttempts = 0;
    let detailAttempts = 0;
    api.get.mockImplementation((url) => {
      if (url === BATCHES_URL) {
        batchAttempts += 1;
        if (batchAttempts === 1) return errorJson('internal_error', 500);
        return okJson({ batches: [makeBatch()] });
      }
      if (url === MANIFESTS_URL) return okJson({ manifests: MANIFESTS });
      if (url === BINS_URL) return okJson({ bins: BINS });
      if (url === DETAIL_URL) {
        detailAttempts += 1;
        if (detailAttempts === 1) return errorJson('internal_error', 500);
        return okJson(detailOf([SCAN_A, SCAN_B]));
      }
      if (url === CANDIDATES_URL) {
        return okJson({ batch_id: BATCH_ID, candidates: CANDIDATES, total: 2 });
      }
      return okJson({});
    });
    renderPage();

    const listAlert = await screen.findByRole('alert');
    expect(listAlert).toHaveTextContent('加载失败 → 重试。');
    fireEvent.click(within(listAlert).getByRole('button', { name: '重试' }));
    const batchCard = await screen.findByTestId(`inbound-stage2-batch-${BATCH_ID}`);
    fireEvent.click(batchCard);

    const detailAlert = await screen.findByRole('alert');
    expect(detailAlert).toHaveTextContent('加载失败 → 重试。');
    fireEvent.click(within(detailAlert).getByRole('button', { name: '重试' }));
    expect(
      await screen.findByTestId(`inbound-stage2-scan-${SCAN_A.scan_id}`),
    ).toBeInTheDocument();
  });

  it('无仓库提示且不发请求', () => {
    warehouseState.warehouseId = null;
    renderPage();
    expect(screen.getByTestId('inbound-stage2-warehouse-required')).toHaveTextContent(
      '请先在顶部选择仓库',
    );
    expect(api.get).not.toHaveBeenCalled();
  });

  it('空批次显示引导下一步的空态', async () => {
    installMocks({ batches: [], manifests: [], bins: [] });
    renderPage();
    expect(
      await screen.findByText('当前仓库没有待处理扫描批次 → 在小程序完成阶段 1 扫描后再回来。'),
    ).toBeInTheDocument();
  });

  it('切换仓库清理旧批次与详情，并请求新仓库数据', async () => {
    installMocks();
    const { rerender } = renderPage();
    await openBatch();
    expect(screen.getByTestId(`inbound-stage2-scan-${SCAN_A.scan_id}`)).toBeInTheDocument();

    api.get.mockImplementation((url) => {
      if (url === '/shipyard/inbound/receipt-batches?warehouse_id=2') {
        return okJson({ batches: [] });
      }
      if (url === '/shipyard/inbound/manifests?warehouse_id=2&limit=200') {
        return okJson({ manifests: [] });
      }
      if (url === '/shipyard/inbound/receiving-bins?warehouse_id=2') {
        return okJson({ bins: [] });
      }
      return okJson({});
    });
    warehouseState.warehouseId = 2;
    await act(async () => {
      rerender(
        <MemoryRouter>
          <ShipyardInboundStage2 />
        </MemoryRouter>,
      );
    });
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(
        '/shipyard/inbound/receipt-batches?warehouse_id=2',
      );
    });
    expect(
      await screen.findByText('当前仓库没有待处理扫描批次 → 在小程序完成阶段 1 扫描后再回来。'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('inbound-stage2-scan-' + SCAN_A.scan_id)).toBeNull();
    expect(screen.queryByTestId('inbound-stage2-result')).toBeNull();
  });
});

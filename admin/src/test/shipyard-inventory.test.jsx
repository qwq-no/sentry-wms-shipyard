import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    postForm: vi.fn(),
  },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

const authState = vi.hoisted(() => ({ role: 'ADMIN' }));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { role: authState.role } }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardInventory from '../pages/ShipyardInventory.jsx';

function okJson(data) {
  return Promise.resolve({
    ok: true,
    status: 200,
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

const summaryPayload = {
  as_of: '2026-12-09',
  zones: [
    {
      zone_id: 11,
      zone_code: 'A',
      zone_name: 'A 区',
      ticket_count: 2,
      pallet_count: 3,
      on_hand_quantity: '12.500',
      pending_quantity: '4.000',
      shortage_ticket_count: 1,
      ship_nos: ['H9301', 'H9302'],
    },
    {
      zone_id: 12,
      zone_code: 'B',
      zone_name: 'B 区',
      ticket_count: 1,
      pallet_count: 1,
      on_hand_quantity: '2.000',
      pending_quantity: '0.000',
      shortage_ticket_count: 0,
      ship_nos: ['H9303'],
    },
  ],
  totals: {
    ticket_count: 3,
    pallet_count: 4,
    on_hand_quantity: '14.500',
    pending_quantity: '4.000',
    shortage_ticket_count: 1,
    ship_nos: ['H9301', 'H9302', 'H9303'],
  },
};

const ticketPayload = {
  ticket_id: 't-1',
  ticket_no: 'TK-001',
  ship_no: 'H9301',
  engineering_no: 'E-1',
  production_drawing_no: 'D-1',
  manufacturer_name: '江南造船',
  material_code: 'M-001',
  item_name: '船用支架',
  item_spec: 'S-100',
  batch_nos: ['B1'],
  declared_quantity: '10.000',
  received_quantity: '6.000',
  on_hand_quantity: '6.000',
  shortage_quantity: '4.000',
  expected_pallet_count: 2,
  pallet_count: 1,
  tag_suffixes: ['-01'],
  status: 'PARTIAL',
  shortage_status: 'SHORT',
  zone_id: 11,
  zone_code: 'A',
  zone_name: 'A 区',
  bin_id: 5,
  bin_code: 'A-01',
  location_path: 'A 区 / A-01',
  created_at: '2026-12-08T02:03:04',
};

const detailPayload = {
  ...ticketPayload,
  pallets: [
    {
      pallet_id: 'p-1',
      tag_suffix: 'P-01',
      batch_no: 'B1',
      factory_pallet_no: 'FP-1',
      installation_pallet_no: 'IP-1',
      status: 'IN_STOCK',
      received_at: '2026-12-08T03:04:05',
    },
    {
      pallet_id: 'p-2',
      tag_suffix: 'P-02',
      batch_no: 'B2',
      factory_pallet_no: 'FP-2',
      installation_pallet_no: 'IP-2',
      status: 'PARTIAL',
      received_at: null,
    },
  ],
};

function listPathCalls() {
  return api.get.mock.calls
    .map((call) => call[0])
    .filter((path) => String(path).startsWith('/shipyard/inventory/tickets?'));
}

function detailPathCalls() {
  return api.get.mock.calls
    .map((call) => call[0])
    .filter((path) => /^\/shipyard\/inventory\/tickets\/t-1\?/.test(String(path)));
}

function binsPathCalls() {
  return api.get.mock.calls
    .map((call) => call[0])
    .filter((path) => String(path).startsWith('/shipyard/inventory/bins?'));
}

function movesPathCalls() {
  return api.get.mock.calls
    .map((call) => call[0])
    .filter((path) => /^\/shipyard\/inventory\/tickets\/t-1\/moves\?/.test(String(path)));
}

const binsPayload = [
  {
    bin_id: 5,
    bin_code: 'A-01',
    zone_id: 11,
    zone_code: 'A',
    zone_name: 'A 区',
    is_active: true,
    location_path: 'A 区 / A-01',
  },
  {
    bin_id: 6,
    bin_code: 'A-02',
    zone_id: 11,
    zone_code: 'A',
    zone_name: 'A 区',
    is_active: true,
    location_path: 'A 区 / A-02',
  },
  {
    bin_id: 7,
    bin_code: 'B-01',
    zone_id: 12,
    zone_code: 'B',
    zone_name: 'B 区',
    is_active: true,
    location_path: 'B 区 / B-01',
  },
];

const movesPayload = [
  {
    move_id: 'm-1',
    from_location_path: 'A 区 / A-01',
    to_location_path: 'B 区 / B-02',
    reason: '盘点偏移',
    moved_by: 'admin',
    moved_at: '2026-12-09T10:20:30',
  },
];

function okPost(data) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  };
}

function failedPost(error, status) {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({ error }),
  };
}

function mockApi({
  total = 1,
  items = [ticketPayload],
  summary = summaryPayload,
  detail = detailPayload,
  failWith = null,
  bins = binsPayload,
  binsFailFirst = false,
  moves = [],
  detailStatus = null,
} = {}) {
  const effectiveDetail = detailStatus ? { ...detail, status: detailStatus } : detail;
  let binsCalls = 0;
  api.get.mockImplementation((path) => {
    if (failWith) return errorJson(failWith);
    if (path.startsWith('/shipyard/inventory/summary?')) return okJson(summary);
    if (path.startsWith('/shipyard/inventory/bins?')) {
      binsCalls += 1;
      if (binsFailFirst && binsCalls === 1) return errorJson('bins_boom', 500);
      return okJson({ bins });
    }
    if (/^\/shipyard\/inventory\/tickets\/[^/]+\/moves\?/.test(path)) {
      return okJson({ moves });
    }
    if (path.startsWith('/shipyard/inventory/tickets/')) return okJson(effectiveDetail);
    if (path.startsWith('/shipyard/inventory/tickets?')) {
      return okJson({ items, total, limit: 50, offset: 0 });
    }
    return okJson({});
  });
}

async function renderLoaded() {
  render(<ShipyardInventory />);
  const zones = await screen.findAllByText('A / A 区');
  expect(zones.length).toBeGreaterThan(0);
}

describe('ShipyardInventory', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    warehouseState.warehouseId = 1;
    await i18n.changeLanguage('zh-CN');
  });

  it('看板渲染各区域与合计，数量按后端字符串原样显示', async () => {
    mockApi();
    await renderLoaded();

    expect(screen.getByText('区域概览')).toBeInTheDocument();
    expect(screen.getAllByText('B / B 区').length).toBeGreaterThan(0);
    expect(screen.getByText('12.500')).toBeInTheDocument();
    expect(screen.getByText('2.000')).toBeInTheDocument();
    expect(screen.getByText('H9301, H9302')).toBeInTheDocument();
    expect(screen.getByText('合计')).toBeInTheDocument();
    expect(screen.getByText('14.500')).toBeInTheDocument();
    expect(screen.getByText('H9301, H9302, H9303')).toBeInTheDocument();
    expect(screen.getByText('数据截至 2026-12-09')).toBeInTheDocument();
  });

  it('列表请求带 warehouse_id、limit=50，第二页 offset=50', async () => {
    mockApi({ total: 60 });
    await renderLoaded();
    await screen.findByText('TK-001');

    await waitFor(() => expect(listPathCalls().length).toBe(1));
    const first = listPathCalls()[0];
    expect(first).toContain('warehouse_id=1');
    expect(first).toContain('limit=50');
    expect(first).toContain('offset=0');

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));

    await waitFor(() => expect(listPathCalls().length).toBe(2));
    expect(listPathCalls()[1]).toContain('warehouse_id=1');
    expect(listPathCalls()[1]).toContain('offset=50');
  });

  it('翻到第二页后切换状态筛选，页码归 1 且请求同时带 status', async () => {
    mockApi({ total: 60 });
    await renderLoaded();
    await screen.findByText('TK-001');

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(listPathCalls().length).toBe(2));
    expect(listPathCalls()[1]).toContain('offset=50');

    fireEvent.change(screen.getByLabelText('状态'), {
      target: { value: 'IN_STOCK' },
    });
    await waitFor(() => expect(listPathCalls().length).toBe(3));
    expect(listPathCalls()[2]).toContain('status=IN_STOCK');
    expect(listPathCalls()[2]).toContain('offset=0');
  });

  it('关键词 300ms 防抖后只发一次请求，带 q 且页码归 1', async () => {
    vi.useFakeTimers();
    try {
      mockApi({ total: 60 });
      render(<ShipyardInventory />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listPathCalls().length).toBe(1);

      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(listPathCalls().length).toBe(2);
      expect(listPathCalls()[1]).toContain('offset=50');

      fireEvent.change(screen.getByLabelText('搜索票货'), {
        target: { value: 'H9301' },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(299);
      });
      expect(listPathCalls().length).toBe(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(listPathCalls().length).toBe(3);
      expect(listPathCalls()[2]).toContain('q=H9301');
      expect(listPathCalls()[2]).toContain('offset=0');
    } finally {
      vi.useRealTimers();
    }
  });

  it('点击票货行加载详情并渲染托盘行', async () => {
    mockApi();
    await renderLoaded();

    fireEvent.click(await screen.findByText('TK-001'));

    expect(await screen.findByText('票货 TK-001')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(
      '/shipyard/inventory/tickets/t-1?warehouse_id=1',
    );
    expect(await screen.findByText('P-01')).toBeInTheDocument();
    expect(screen.getByText('FP-1')).toBeInTheDocument();
    expect(screen.getByText('IP-2')).toBeInTheDocument();
    expect(screen.getByText('库位路径')).toBeInTheDocument();
  });

  it('没有匹配数据时显示空态文案', async () => {
    mockApi({ items: [], total: 0 });
    render(<ShipyardInventory />);

    expect(
      await screen.findByText('没有符合筛选条件的票货。'),
    ).toBeInTheDocument();
    expect(screen.getByText('第 1 / 1 页（共 0 条）')).toBeInTheDocument();
  });

  it('接口失败时显示可读中文错误，不回显后端原始 error', async () => {
    mockApi({ failWith: 'sqlalchemy_internal_boom' });
    render(<ShipyardInventory />);

    const messages = await screen.findAllByText('查询失败，请稍后重试。');
    expect(messages.length).toBeGreaterThan(0);
    expect(screen.queryByText(/sqlalchemy_internal_boom/)).toBeNull();
    // The error alert replaces the table: no empty-state copy and no paginator.
    expect(screen.queryByText('没有符合筛选条件的票货。')).toBeNull();
    expect(screen.queryByText('第 1 / 1 页（共 0 条）')).toBeNull();
  });

  it('未选择仓库时只提示选择仓库，不发起任何请求', async () => {
    mockApi();
    warehouseState.warehouseId = null;
    render(<ShipyardInventory />);

    expect(await screen.findByText('请先在顶部选择仓库')).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('切换仓库时旧响应不覆盖新结果', async () => {
    let resolveSlow;
    const slow = new Promise((resolve) => {
      resolveSlow = resolve;
    });

    api.get.mockImplementation((path) => {
      if (path.startsWith('/shipyard/inventory/summary?')) return okJson(summaryPayload);
      if (path.startsWith('/shipyard/inventory/tickets?')) {
        if (path.includes('warehouse_id=1')) return slow;
        return okJson({
          items: [{ ...ticketPayload, ticket_id: 't-2', ticket_no: 'TK-002' }],
          total: 1,
          limit: 50,
          offset: 0,
        });
      }
      return okJson({});
    });

    const view = render(<ShipyardInventory />);
    await waitFor(() => expect(listPathCalls().length).toBe(1));
    const firstPath = listPathCalls()[0];
    expect(firstPath).toContain('warehouse_id=1');

    warehouseState.warehouseId = 2;
    view.rerender(<ShipyardInventory />);
    expect(await screen.findByText('TK-002')).toBeInTheDocument();

    await act(async () => {
      resolveSlow({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ items: [ticketPayload], total: 1, limit: 50, offset: 0 }),
      });
      await Promise.resolve();
    });

    expect(screen.queryByText('TK-001')).toBeNull();
    expect(screen.getByText('TK-002')).toBeInTheDocument();
  });
});

async function renderAndOpenDetail(options = {}) {
  mockApi(options);
  render(<ShipyardInventory />);
  await screen.findAllByText('A / A 区');
  fireEvent.click(await screen.findByText('TK-001'));
  await screen.findByText('票货 TK-001');
}

async function renderAndOpenMove(options = {}) {
  await renderAndOpenDetail({ detailStatus: 'IN_STOCK', ...options });
  fireEvent.click(await screen.findByRole('button', { name: '改派区域' }));
  await screen.findByText('改派票货 TK-001');
  await screen.findByLabelText('目标库位');
}

describe('ShipyardInventory ticket move', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    warehouseState.warehouseId = 1;
    authState.role = 'ADMIN';
    await i18n.changeLanguage('zh-CN');
  });

  it('IN_STOCK 详情显示改派入口，EXPECTED 不显示', async () => {
    mockApi({ detailStatus: 'IN_STOCK' });
    const view = render(<ShipyardInventory />);
    await screen.findAllByText('A / A 区');
    fireEvent.click(await screen.findByText('TK-001'));

    expect(await screen.findByRole('button', { name: '改派区域' })).toBeInTheDocument();
    view.unmount();
    vi.clearAllMocks();

    mockApi({ detailStatus: 'EXPECTED' });
    render(<ShipyardInventory />);
    await screen.findAllByText('A / A 区');
    fireEvent.click(await screen.findByText('TK-001'));

    expect(await screen.findByText('票货 TK-001')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '改派区域' })).toBeNull();
  });

  it('VIEWER 不显示改派入口', async () => {
    authState.role = 'VIEWER';
    await renderAndOpenDetail({ detailStatus: 'IN_STOCK' });

    expect(screen.queryByRole('button', { name: '改派区域' })).toBeNull();
  });

  it('改派弹窗只拉一次 bins，排除当前库位并按区域分组', async () => {
    await renderAndOpenMove();

    await waitFor(() => expect(binsPathCalls().length).toBe(1));
    expect(binsPathCalls()[0]).toBe('/shipyard/inventory/bins?warehouse_id=1');
    expect(screen.getByRole('group', { name: 'A - A 区' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /A-01/ })).toBeNull();
    expect(screen.getByRole('option', { name: 'A 区 / A-02' })).toBeInTheDocument();
  });

  it('原因为空时前端拦截，不发 POST', async () => {
    await renderAndOpenMove();

    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    expect(await screen.findByText('请填写改派原因。')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('填原因提交：POST 路径与 body 正确（数字 bin_id、去首尾空白）', async () => {
    await renderAndOpenMove();
    api.post.mockResolvedValueOnce(okPost({ ticket: {}, move: {} }));

    fireEvent.change(screen.getByLabelText('目标库位'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('改派原因'), {
      target: { value: '  盘点偏移  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith(
      '/shipyard/inventory/tickets/t-1/move',
      { bin_id: 6, reason: '盘点偏移' },
    );
  });

  it('改派成功：关闭弹窗、显示成功提示并刷新详情、历史与列表', async () => {
    await renderAndOpenMove();
    api.post.mockResolvedValueOnce(okPost({ ticket: {}, move: {} }));
    expect(detailPathCalls().length).toBe(1);
    expect(movesPathCalls().length).toBe(1);
    expect(listPathCalls().length).toBe(1);

    fireEvent.change(screen.getByLabelText('目标库位'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('改派原因'), { target: { value: '盘点偏移' } });
    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    expect(await screen.findByText('改派成功')).toBeInTheDocument();
    expect(screen.queryByText('改派票货 TK-001')).toBeNull();
    await waitFor(() => expect(detailPathCalls().length).toBe(2));
    await waitFor(() => expect(movesPathCalls().length).toBe(2));
    await waitFor(() => expect(listPathCalls().length).toBe(2));
  });

  it('409 ticket_move_not_allowed：显示中文、弹窗与输入保留、不回显原始 error', async () => {
    await renderAndOpenMove();
    api.post.mockResolvedValueOnce(failedPost('ticket_move_not_allowed', 409));

    fireEvent.change(screen.getByLabelText('目标库位'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('改派原因'), { target: { value: '盘点偏移' } });
    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    expect(await screen.findByText('当前状态不允许改派。')).toBeInTheDocument();
    expect(screen.getByText('改派票货 TK-001')).toBeInTheDocument();
    expect(screen.getByLabelText('改派原因')).toHaveValue('盘点偏移');
    expect(screen.queryByText(/ticket_move_not_allowed/)).toBeNull();
  });

  it('409 ticket_move_noop：显示目标库位与当前库位相同', async () => {
    await renderAndOpenMove();
    api.post.mockResolvedValueOnce(failedPost('ticket_move_noop', 409));

    fireEvent.change(screen.getByLabelText('目标库位'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('改派原因'), { target: { value: '盘点偏移' } });
    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    expect(await screen.findByText('目标库位与当前库位相同。')).toBeInTheDocument();
  });

  it('历史区渲染 from→to、原因与操作人；无记录时显示空态', async () => {
    mockApi({ detailStatus: 'IN_STOCK', moves: movesPayload });
    const view = render(<ShipyardInventory />);
    await screen.findAllByText('A / A 区');
    fireEvent.click(await screen.findByText('TK-001'));

    expect(await screen.findByText('改派记录')).toBeInTheDocument();
    expect(await screen.findByText('A 区 / A-01 → B 区 / B-02')).toBeInTheDocument();
    expect(screen.getByText('盘点偏移')).toBeInTheDocument();
    expect(screen.getByText('admin')).toBeInTheDocument();

    view.unmount();
    vi.clearAllMocks();

    mockApi({ detailStatus: 'IN_STOCK', moves: [] });
    render(<ShipyardInventory />);
    await screen.findAllByText('A / A 区');
    fireEvent.click(await screen.findByText('TK-001'));

    expect(await screen.findByText('暂无改派记录。')).toBeInTheDocument();
  });

  it('bins 加载失败：显示错误与重试，不显示空态；重试后再拉一次', async () => {
    await renderAndOpenDetail({ detailStatus: 'IN_STOCK', binsFailFirst: true });
    fireEvent.click(await screen.findByRole('button', { name: '改派区域' }));
    await screen.findByText('改派票货 TK-001');

    expect(
      await screen.findByText('库位加载失败，请稍后重试。'),
    ).toBeInTheDocument();
    expect(screen.queryByText('当前仓库没有可改派的其他库位。')).toBeNull();
    expect(binsPathCalls().length).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    await waitFor(() => expect(binsPathCalls().length).toBe(2));
    expect(await screen.findByLabelText('目标库位')).toBeInTheDocument();
    expect(screen.queryByText('库位加载失败，请稍后重试。')).toBeNull();
  });

  it('停用的库位不出现在改派选项里', async () => {
    const inactiveBin = {
      bin_id: 8,
      bin_code: 'B-02',
      zone_id: 12,
      zone_code: 'B',
      zone_name: 'B 区',
      is_active: false,
      location_path: 'B 区 / B-02',
    };
    await renderAndOpenMove({ bins: [...binsPayload, inactiveBin] });

    expect(screen.queryByRole('option', { name: /B-02/ })).toBeNull();
    expect(screen.getByRole('option', { name: 'B 区 / B-01' })).toBeInTheDocument();
  });

  it('409 bin_inactive：显示目标库位已停用且弹窗仍在', async () => {
    await renderAndOpenMove();
    api.post.mockResolvedValueOnce(failedPost('bin_inactive', 409));

    fireEvent.change(screen.getByLabelText('目标库位'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('改派原因'), { target: { value: '盘点偏移' } });
    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    expect(
      await screen.findByText('目标库位已停用，请重新选择。'),
    ).toBeInTheDocument();
    expect(screen.getByText('改派票货 TK-001')).toBeInTheDocument();
  });

  it('403 Permission denied：显示本地禁止文案且不回显原始 error', async () => {
    await renderAndOpenMove();
    api.post.mockResolvedValueOnce(failedPost('Permission denied', 403));

    fireEvent.change(screen.getByLabelText('目标库位'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('改派原因'), { target: { value: '盘点偏移' } });
    fireEvent.click(screen.getByRole('button', { name: '确认改派' }));

    expect(await screen.findByText('当前账号没有改派权限。')).toBeInTheDocument();
    expect(screen.queryByText(/Permission denied/)).toBeNull();
  });
});

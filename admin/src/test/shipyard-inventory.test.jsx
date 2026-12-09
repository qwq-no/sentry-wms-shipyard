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

function mockApi({
  total = 1,
  items = [ticketPayload],
  summary = summaryPayload,
  detail = detailPayload,
  failWith = null,
} = {}) {
  api.get.mockImplementation((path) => {
    if (failWith) return errorJson(failWith);
    if (path.startsWith('/shipyard/inventory/summary?')) return okJson(summary);
    if (path.startsWith('/shipyard/inventory/tickets/')) return okJson(detail);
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

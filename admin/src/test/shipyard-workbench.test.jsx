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
import ShipyardWorkbench from '../pages/ShipyardWorkbench.jsx';

const SUMMARY_URL = '/shipyard/workbench/summary?warehouse_id=1';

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
  warehouse_id: 1,
  generated_at: '2026-12-18T10:00:00',
  pending_receiving_tickets: 3,
  pending_outbound_tickets: 4,
  shortage_tickets: 2,
  open_inbound_exceptions: 1,
  active_reversals: 3,
  open_exception_total: 4,
  overdue_receiving_tickets: 5,
};

function renderWorkbench() {
  return render(
    <MemoryRouter>
      <ShipyardWorkbench />
    </MemoryRouter>,
  );
}

function cardValue(testId) {
  return within(screen.getByTestId(testId)).getByText(/^\d+$/).textContent;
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

describe('F100 船厂工作台', () => {
  it('成功加载：四个主数字、异常明细与逾期待收货按字段映射', async () => {
    api.get.mockImplementation((url) => {
      expect(url).toBe(SUMMARY_URL);
      return okJson(summaryPayload);
    });

    renderWorkbench();

    await waitFor(() => {
      expect(cardValue('workbench-card-pending-receiving')).toBe('3');
    });
    expect(screen.getByRole('heading', { level: 1, name: '船厂工作台' }))
      .toHaveClass('sr-only');
    expect(cardValue('workbench-card-pending-outbound')).toBe('4');
    expect(cardValue('workbench-card-shortage')).toBe('2');
    expect(cardValue('workbench-card-open-exceptions')).toBe('4');
    expect(screen.getByTestId('workbench-overdue')).toHaveTextContent('逾期待收货票数');
    expect(screen.getByTestId('workbench-overdue')).toHaveTextContent('5');

    expect(screen.queryByTestId('workbench-exception-detail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开明细' }));
    const detail = screen.getByTestId('workbench-exception-detail');
    expect(detail).toHaveTextContent('入库异常');
    expect(detail).toHaveTextContent('1');
    expect(detail).toHaveTextContent('撤销中');
    expect(detail).toHaveTextContent('3');
    expect(detail).not.toHaveTextContent('收货差异');
    expect(detail).not.toHaveTextContent('隔离票数');
    expect(screen.getByRole('button', { name: '收起明细' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: '收起明细' }));
    expect(screen.queryByTestId('workbench-exception-detail')).toBeNull();

    for (const [label, href] of [
      ['入库清单', '/shipyard-inbound'],
      ['入库分配确认', '/shipyard-inbound-batches'],
      ['入库异常处理', '/shipyard-inbound-exceptions'],
      ['出库', '/shipyard-outbound'],
      ['库存', '/shipyard-inventory'],
      ['报表', '/shipyard-reports'],
    ]) {
      expect(screen.getByRole('link', { name: label })).toHaveAttribute('href', href);
    }
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('接口失败显示错误与重试，点击重试后恢复', async () => {
    api.get
      .mockImplementationOnce(() => errorJson('internal_error'))
      .mockImplementationOnce(() => okJson(summaryPayload));

    renderWorkbench();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('工作台加载失败');
    expect(screen.queryByTestId('workbench-card-pending-receiving')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    await waitFor(() => {
      expect(cardValue('workbench-card-pending-receiving')).toBe('3');
    });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.get).toHaveBeenNthCalledWith(1, SUMMARY_URL);
    expect(api.get).toHaveBeenNthCalledWith(2, SUMMARY_URL);
  });

  it('空数据或字段缺失时显示 0，不显示逾期提示', async () => {
    api.get.mockImplementation(() => okJson({}));

    renderWorkbench();

    await waitFor(() => {
      expect(cardValue('workbench-card-pending-receiving')).toBe('0');
    });
    expect(cardValue('workbench-card-pending-outbound')).toBe('0');
    expect(cardValue('workbench-card-shortage')).toBe('0');
    expect(cardValue('workbench-card-open-exceptions')).toBe('0');
    expect(screen.queryByTestId('workbench-overdue')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '展开明细' }));
    const detail = screen.getByTestId('workbench-exception-detail');
    expect(detail).toHaveTextContent('入库异常0');
    expect(detail).toHaveTextContent('撤销中0');
  });

  it('仓库切换重新请求并丢弃旧仓库的迟到响应', async () => {
    let resolveFirst;
    const firstResponse = new Promise((resolve) => {
      resolveFirst = () => resolve(okJson({
        ...summaryPayload,
        pending_receiving_tickets: 9,
      }));
    });
    api.get.mockImplementation((url) => {
      if (url === '/shipyard/workbench/summary?warehouse_id=1') return firstResponse;
      if (url === '/shipyard/workbench/summary?warehouse_id=2') {
        return okJson({ ...summaryPayload, pending_receiving_tickets: 2 });
      }
      return okJson({});
    });

    const { rerender } = renderWorkbench();

    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/shipyard/workbench/summary?warehouse_id=1');
    });

    warehouseState.warehouseId = 2;
    rerender(
      <MemoryRouter>
        <ShipyardWorkbench />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(cardValue('workbench-card-pending-receiving')).toBe('2');
    });
    expect(api.get).toHaveBeenCalledWith('/shipyard/workbench/summary?warehouse_id=2');

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    expect(cardValue('workbench-card-pending-receiving')).toBe('2');
  });

  it('未选择仓库时提示先选仓库且不发请求', async () => {
    warehouseState.warehouseId = null;

    renderWorkbench();

    expect(screen.getByTestId('workbench-warehouse-required')).toHaveTextContent(
      '请先在顶部选择仓库。',
    );
    expect(api.get).not.toHaveBeenCalled();
    expect(screen.getByTestId('workbench-shortcuts')).toBeInTheDocument();
  });

  it('快捷入口沿用 NAV 可见性，只显示当前用户有权限的入口', async () => {
    authState.user = { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] };
    api.get.mockImplementation(() => okJson(summaryPayload));

    renderWorkbench();

    await waitFor(() => {
      expect(cardValue('workbench-card-pending-receiving')).toBe('3');
    });
    expect(screen.getByRole('link', { name: '出库' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '入库清单' })).toBeNull();
    expect(screen.queryByRole('link', { name: '入库分配确认' })).toBeNull();
    expect(screen.queryByRole('link', { name: '入库异常处理' })).toBeNull();
    expect(screen.queryByRole('link', { name: '库存' })).toBeNull();
    expect(screen.queryByRole('link', { name: '报表' })).toBeNull();
  });
});

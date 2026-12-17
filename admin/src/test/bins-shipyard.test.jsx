import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const apiGetMock = vi.fn();
const apiPostMock = vi.fn();
const apiPutMock = vi.fn();
const apiDeleteMock = vi.fn();

vi.mock('../api.js', () => ({
  api: {
    get: (...args) => apiGetMock(...args),
    post: (...args) => apiPostMock(...args),
    put: (...args) => apiPutMock(...args),
    delete: (...args) => apiDeleteMock(...args),
  },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

import i18n from '../i18n/index.js';
import Bins from '../pages/Bins.jsx';

function okJson(body) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
}

function errorJson(status, body = {}) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve(body),
  });
}

const binOne = {
  bin_id: 5,
  zone_id: 11,
  zone_name: 'A 区',
  zone_code: 'A',
  bin_code: 'A-01',
  bin_barcode: 'B-005',
  bin_type: 'Pickable',
  aisle: 'A1',
  pick_sequence: 1,
  is_active: true,
};

const binTwo = {
  ...binOne,
  bin_id: 9,
  zone_id: 12,
  zone_name: 'B 区',
  zone_code: 'B',
  bin_code: 'B-02',
  bin_barcode: 'B-009',
};

const occupancy = {
  bin_id: 5,
  ticket_count: 2,
  pallet_count: 3,
  on_hand_quantity: '6.000',
  mapped_ship_nos: ['H9301', 'H9302'],
};

const detailTicket = {
  ticket_id: 't-1',
  ticket_no: 'TK-001',
  ship_no: 'H9301',
  material_code: 'M-001',
  item_name: '船用支架',
  item_spec: 'S-100',
  on_hand_quantity: '6.000',
  status: 'IN_STOCK',
  tag_suffixes: ['1-1', '1-2'],
};

function binsFor(warehouseId) {
  return warehouseId === 1 ? [binOne] : [binTwo];
}

function mockApi({
  occupancyBins = [occupancy],
  occupancyFailures = 0,
  detail = { bin: occupancy, tickets: [detailTicket] },
  detailStatus = 200,
} = {}) {
  let remainingOccupancyFailures = occupancyFailures;
  apiGetMock.mockImplementation((path) => {
    if (path.startsWith('/admin/bins')) {
      const warehouseId = path.includes('warehouse_id=2') ? 2 : 1;
      const bins = binsFor(warehouseId);
      return okJson({ bins, page: 1, pages: 1, total: bins.length, per_page: 50 });
    }
    if (path.startsWith('/admin/zones')) {
      return okJson({ zones: [{ zone_id: 11, zone_code: 'A', zone_name: 'A 区' }] });
    }
    if (path.startsWith('/shipyard/inventory/bins?')) {
      if (remainingOccupancyFailures > 0) {
        remainingOccupancyFailures -= 1;
        return errorJson(403, { error: 'role_forbidden' });
      }
      const warehouseId = path.includes('warehouse_id=2') ? 2 : 1;
      return okJson({
        bins: warehouseId === 1
          ? occupancyBins
          : [{ ...occupancy, bin_id: 9, ticket_count: 1, pallet_count: 1, on_hand_quantity: '1.500' }],
      });
    }
    if (path.startsWith('/shipyard/inventory/bins/5?')) {
      if (detailStatus !== 200) return errorJson(detailStatus, { error: 'role_forbidden' });
      return okJson(detail);
    }
    if (path.startsWith('/shipyard/inventory/bins/9?')) {
      return okJson({
        bin: { ...occupancy, bin_id: 9, bin_code: 'B-02', ticket_count: 1, pallet_count: 1, on_hand_quantity: '1.500' },
        tickets: [],
      });
    }
    return okJson({});
  });
}

async function renderBins() {
  const view = render(
    <MemoryRouter>
      <Bins />
    </MemoryRouter>,
  );
  await screen.findByText('A-01');
  return view;
}

function rowCells() {
  const row = screen.getByText('A-01').closest('tr');
  return within(row).getAllByRole('cell');
}

describe('Bins shipyard occupancy (F96)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    warehouseState.warehouseId = 1;
    await i18n.changeLanguage('zh-CN');
    mockApi();
  });

  it('shows ticket, pallet and on-hand occupancy in the list without opening a bin', async () => {
    await renderBins();
    await waitFor(() => expect(apiGetMock).toHaveBeenCalledWith(
      '/shipyard/inventory/bins?warehouse_id=1&include_inactive=true',
    ));

    const cells = rowCells();
    // Keep the admin columns, then the three B94 occupancy columns in order.
    expect(cells[0]).toHaveTextContent('A-01');
    expect(cells[4]).toHaveTextContent('2');
    expect(cells[5]).toHaveTextContent('3');
    expect(cells[6]).toHaveTextContent('6');
    expect(cells[6]).not.toHaveTextContent('6.000');
    expect(screen.getByRole('heading', { name: '库位' })).toHaveClass('sr-only');
    // The legacy SKU inventory was not part of this list and is not fetched.
    expect(apiGetMock.mock.calls.some(([path]) => path.startsWith('/admin/bins/5'))).toBe(false);
  });

  it('shows zeros when a bin has no occupancy', async () => {
    mockApi({ occupancyBins: [] });
    await renderBins();

    const cells = rowCells();
    expect(cells[4]).toHaveTextContent('0');
    expect(cells[5]).toHaveTextContent('0');
    expect(cells[6]).toHaveTextContent('0');
  });

  it('keeps the list usable when occupancy is forbidden and retries locally', async () => {
    mockApi({ occupancyFailures: 1 });
    await renderBins();

    expect(await screen.findByText(
      '当前账号没有查看船厂占用的权限 → 列表仍可管理；需要时联系管理员开通「库存」页面权限。',
    )).toBeInTheDocument();
    expect(rowCells()[4]).toHaveTextContent('—');
    expect(screen.getByText('A-01')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(rowCells()[4]).toHaveTextContent('2'));
    expect(screen.queryByText(
      '当前账号没有查看船厂占用的权限 → 列表仍可管理；需要时联系管理员开通「库存」页面权限。',
    )).toBeNull();
  });

  it('opens B94 bin detail with cargo tickets and never shows legacy SKU inventory', async () => {
    await renderBins();
    await waitFor(() => expect(rowCells()[4]).toHaveTextContent('2'));

    fireEvent.click(screen.getByText('A-01'));

    expect(await screen.findByText('TK-001')).toBeInTheDocument();
    expect(apiGetMock).toHaveBeenCalledWith('/shipyard/inventory/bins/5?warehouse_id=1');
    expect(apiGetMock.mock.calls.some(([path]) => path === '/admin/bins/5')).toBe(false);
    expect(screen.getByText('当前占用票货')).toBeInTheDocument();
    expect(screen.getByText('H9301, H9302')).toBeInTheDocument();
    expect(screen.getByText('M-001 / 船用支架 / S-100')).toBeInTheDocument();
    expect(screen.getByText('1-1, 1-2')).toBeInTheDocument();
    expect(screen.getByText('在库')).toBeInTheDocument();
    expect(screen.queryByText('库存信息')).toBeNull();
    expect(screen.queryByText('SKU')).toBeNull();
  });

  it('shows the empty occupancy state when the B94 detail has no tickets', async () => {
    mockApi({ detail: { bin: occupancy, tickets: [] } });
    await renderBins();
    await waitFor(() => expect(rowCells()[4]).toHaveTextContent('2'));

    fireEvent.click(screen.getByText('A-01'));

    expect(await screen.findByText(
      '该库位暂无占用票货 → 可在「船厂库存看板」查看其他库位。',
    )).toBeInTheDocument();
    expect(screen.queryByText('库存信息')).toBeNull();
    expect(screen.queryByText('SKU')).toBeNull();
  });

  it('keeps an explicit error in the detail modal when B94 detail fails', async () => {
    mockApi({ detailStatus: 403 });
    await renderBins();
    await waitFor(() => expect(rowCells()[4]).toHaveTextContent('2'));

    fireEvent.click(screen.getByText('A-01'));

    expect(await screen.findByText(
      '当前账号没有查看船厂占用的权限 → 联系管理员开通「库存」页面权限。',
    )).toBeInTheDocument();
    expect(screen.queryByText('库存信息')).toBeNull();
  });

  it('reloads occupancy for the newly selected warehouse and drops the old row', async () => {
    const view = await renderBins();
    await waitFor(() => expect(rowCells()[4]).toHaveTextContent('2'));

    warehouseState.warehouseId = 2;
    view.rerender(
      <MemoryRouter>
        <Bins />
      </MemoryRouter>,
    );

    expect(await screen.findByText('B-02')).toBeInTheDocument();
    expect(screen.queryByText('A-01')).toBeNull();
    expect(apiGetMock.mock.calls.some(([path]) => (
      path.startsWith('/shipyard/inventory/bins?warehouse_id=2')
    ))).toBe(true);
    await waitFor(() => {
      const cells = within(screen.getByText('B-02').closest('tr')).getAllByRole('cell');
      expect(cells[4]).toHaveTextContent('1');
      expect(cells[6]).toHaveTextContent('1.5');
    });
  });
});

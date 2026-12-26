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
  bin_code: 'B-02',
  bin_barcode: 'B-009',
};

function binsFor(warehouseId) {
  return warehouseId === 1 ? [binOne] : [binTwo];
}

function mockAdminApi() {
  apiGetMock.mockImplementation((path) => {
    if (path.startsWith('/admin/bins')) {
      const warehouseId = path.includes('warehouse_id=2') ? 2 : 1;
      const bins = binsFor(warehouseId);
      return okJson({ bins, page: 1, pages: 1, total: bins.length, per_page: 50 });
    }
    if (path.startsWith('/admin/zones')) {
      return okJson({ zones: [{ zone_id: 11, zone_code: 'A', zone_name: 'A 区' }] });
    }
    return errorJson(404, { error: 'unexpected_request' });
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

function rowCells(code = 'A-01') {
  const row = screen.getByText(code).closest('tr');
  return within(row).getAllByRole('cell');
}

function expectOnlyAdminRequests() {
  const paths = apiGetMock.mock.calls.map(([path]) => path);
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths) {
    expect(path.startsWith('/admin/bins?') || path.startsWith('/admin/zones?')).toBe(true);
    expect(path).not.toContain('/shipyard/');
    expect(path).not.toContain('/inventory/');
  }
}

describe('Bins base data without legacy ticket occupancy (F161)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    warehouseState.warehouseId = 1;
    await i18n.changeLanguage('zh-CN');
    mockAdminApi();
  });

  it('loads only /admin bins and zones and shows base columns without occupancy', async () => {
    await renderBins();

    expect(apiGetMock).toHaveBeenCalledWith('/admin/bins?warehouse_id=1&page=1&per_page=50');
    expect(apiGetMock).toHaveBeenCalledWith('/admin/zones?warehouse_id=1');
    expectOnlyAdminRequests();

    const cells = rowCells();
    expect(cells[0]).toHaveTextContent('A-01');
    expect(cells[1]).toHaveTextContent('B-005');
    expect(cells[2]).toHaveTextContent('Pickable');
    expect(cells[3]).toHaveTextContent('A 区');
    expect(cells[4]).toHaveTextContent('A1');
    expect(cells[5]).toHaveTextContent('1');
    expect(cells[6]).toHaveTextContent('是');
    expect(cells[7]).toContainElement(screen.getByRole('button', { name: '编辑' }));

    expect(screen.queryByRole('columnheader', { name: '票货数' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '托盘数' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '在库数量' })).toBeNull();
    expect(screen.queryByText(/船厂占用/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('heading', { name: '库位' })).toHaveClass('sr-only');
  });

  it('opens bin detail from the loaded admin row without another API request', async () => {
    await renderBins();
    const callsBeforeClick = apiGetMock.mock.calls.length;

    fireEvent.click(screen.getByText('A-01'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: '库位 A-01' })).toBeInTheDocument();
    expect(within(dialog).getByText('A-01')).toBeInTheDocument();
    expect(within(dialog).getByText('B-005')).toBeInTheDocument();
    expect(within(dialog).getByText('Pickable')).toBeInTheDocument();
    expect(within(dialog).getByText('A 区')).toBeInTheDocument();
    expect(within(dialog).getByText('A1')).toBeInTheDocument();
    expect(within(dialog).getByText('1')).toBeInTheDocument();
    expect(within(dialog).getByText('是')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '编辑' })).toBeInTheDocument();

    expect(within(dialog).queryByText('当前占用票货')).toBeNull();
    expect(within(dialog).queryByText('定置船号')).toBeNull();
    expect(within(dialog).queryByText('位置')).toBeNull();
    expect(within(dialog).queryByRole('columnheader')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apiGetMock).toHaveBeenCalledTimes(callsBeforeClick);
    expectOnlyAdminRequests();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭 库位 A-01' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('switches warehouse with /admin data and clears the previous selection', async () => {
    const view = await renderBins();
    fireEvent.click(screen.getByText('A-01'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();

    warehouseState.warehouseId = 2;
    view.rerender(
      <MemoryRouter>
        <Bins />
      </MemoryRouter>,
    );

    expect(await screen.findByText('B-02')).toBeInTheDocument();
    expect(screen.queryByText('A-01')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiGetMock).toHaveBeenCalledWith('/admin/bins?warehouse_id=2&page=1&per_page=50');
    expect(apiGetMock).toHaveBeenCalledWith('/admin/zones?warehouse_id=2');
    await waitFor(() => expect(rowCells('B-02')[3]).toHaveTextContent('B 区'));
    expectOnlyAdminRequests();
  });
});

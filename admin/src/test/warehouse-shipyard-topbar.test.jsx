import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  setWarehouseId: null,
  warehouseId: 3,
  warehouses: [
    { warehouse_id: 1, warehouse_code: 'APT-LAB', warehouse_name: 'Apartment Test Lab' },
    { warehouse_id: 2, warehouse_code: 'VIRTUAL', warehouse_name: 'Virtual Warehouse' },
    { warehouse_id: 3, warehouse_code: 'DEMO-QD', warehouse_name: '启东前置仓' },
  ],
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({
    warehouses: state.warehouses,
    warehouseId: state.warehouseId,
    warehouse: state.warehouses.find((item) => item.warehouse_id === state.warehouseId),
    setWarehouseId: state.setWarehouseId,
  }),
}));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({
    user: { username: 'demo', role: 'ADMIN', full_name: 'Demo User' },
    logout: vi.fn(),
  }),
}));

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(() => Promise.resolve({
      ok: false,
      status: 404,
      json: async () => ({}),
    })),
  },
}));

import i18n from '../i18n/index.js';
import TopBar from '../components/TopBar.jsx';

function renderAt(path) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <TopBar />
    </MemoryRouter>,
  );
}

describe('F231 TopBar shipyard fixed warehouse', () => {
  beforeEach(async () => {
    state.setWarehouseId = vi.fn();
    state.warehouseId = 3;
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(() => {
    cleanup();
  });

  it('船厂页面只显示固定仓名，不显示旧仓选项或下拉', () => {
    renderAt('/shipyard-prewarehouse/daily-needs');
    const fixed = screen.getByTestId('topbar-warehouse-fixed');
    expect(fixed).toHaveTextContent('启东前置仓');
    fireEvent.click(fixed);
    expect(screen.queryByText('APT-LAB')).toBeNull();
    expect(screen.queryByText('VIRTUAL')).toBeNull();
    expect(screen.queryByText('DEMO-QD')).toBeNull();
    expect(screen.queryByRole('button', { name: 'APT-LAB' })).toBeNull();
    expect(state.setWarehouseId).not.toHaveBeenCalled();
  });

  it('老 WMS 页面保留原仓库切换器，仍可切换仓库', () => {
    renderAt('/items');
    expect(screen.queryByTestId('topbar-warehouse-fixed')).toBeNull();
    const picker = document.querySelector('.topbar-wh-picker');
    fireEvent.click(picker);
    expect(screen.getByText('APT-LAB')).toBeInTheDocument();
    expect(screen.getByText('Virtual Warehouse')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Apartment Test Lab'));
    expect(state.setWarehouseId).toHaveBeenCalledWith(1);
  });
});

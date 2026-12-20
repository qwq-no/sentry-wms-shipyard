import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: 1 }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import Zones from '../pages/Zones.jsx';

function okJson(data) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  });
}

async function openCreateModal() {
  render(<Zones />);
  await screen.findByText('未找到区域');
  fireEvent.click(screen.getByRole('button', { name: '新建区域' }));
  return screen.getByRole('combobox');
}

describe('Zones zone types', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    api.get.mockImplementation((path) => {
      if (path.startsWith('/admin/zones')) return okJson({ zones: [] });
      return okJson({});
    });
  });

  it('区域类型下拉只保留当前仓库支持的五种类型，不再提供 QUARANTINE', async () => {
    const select = await openCreateModal();

    expect(
      Array.from(select.options).map((option) => option.value),
    ).toEqual([
      '',
      'RECEIVING',
      'STORAGE',
      'PICKING',
      'STAGING',
      'SHIPPING',
    ]);
    expect(within(select).queryByRole('option', { name: 'QUARANTINE' })).toBeNull();
  });

  it('选中 STORAGE 后保存请求带上 zone_type', async () => {
    const select = await openCreateModal();
    const dialog = select.closest('.modal');
    const [codeInput, nameInput] = within(dialog).getAllByRole('textbox');
    fireEvent.change(codeInput, { target: { value: 'S1' } });
    fireEvent.change(nameInput, { target: { value: '存储区' } });
    fireEvent.change(select, { target: { value: 'STORAGE' } });
    api.post.mockResolvedValue(okJson({ zone: { zone_id: 1 } }));

    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(api.post.mock.calls[0][0]).toBe('/admin/zones');
    expect(api.post.mock.calls[0][1]).toMatchObject({
      warehouse_id: 1,
      zone_code: 'S1',
      zone_name: '存储区',
      zone_type: 'STORAGE',
    });

    await waitFor(() => expect(screen.queryByRole('combobox')).toBeNull());
    await act(async () => {
      await Promise.resolve();
    });
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    postForm: vi.fn(),
  },
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: 1 }),
}));

const authState = vi.hoisted(() => ({ role: 'SHIPYARD_MANAGER' }));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { role: authState.role } }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardInbound from '../pages/ShipyardInbound.jsx';

function okJson(data) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  });
}

const blockedPayload = {
  manifest: {
    manifest_id: 'm-1',
    manifest_no: 'IN-20261209-001',
    status: 'PARSED',
    expected_arrival_date: '2026-12-20',
  },
  lines: [
    {
      line_id: 'line-1',
      source_row_no: '7',
      ship_no: 'H9301',
      engineering_no: 'E-9301',
      production_drawing_no: 'D-9',
      item_name: '船用支架',
      item_spec: 'S-100',
      declared_quantity: '6.000',
      unit: '件',
      zone_status: 'MISSING',
      suggested_bin: null,
      binding: { status: 'NOT_CONFIGURED' },
    },
  ],
  validation: {
    can_confirm: false,
    missing_zone_ship_nos: ['H9301', 'H9302'],
    binding_error_count: 1,
    blocking_errors: [
      {
        code: 'ZONE_CONFIGURATION_REQUIRED',
        ship_nos: ['H9301', 'H9302'],
      },
      {
        code: 'BINDING_CONFIGURATION_REQUIRED',
        lines: [
          {
            source_row_no: '7',
            ship_no: 'H9301',
            production_drawing_no: 'D-9',
            status: 'NOT_CONFIGURED',
          },
        ],
      },
    ],
    summary: {
      line_count: 1,
      ship_count: 2,
      total_quantity: '6.000',
    },
  },
};

const readyPayload = {
  ...blockedPayload,
  lines: [
    {
      ...blockedPayload.lines[0],
      zone_status: 'READY',
      suggested_bin: {
        bin_id: 'b-1',
        bin_code: 'A1',
        zone_code: 'A',
        zone_name: 'A 区',
        location_path: 'A 区 / A1',
      },
      binding: { status: 'MATCHED' },
    },
  ],
  validation: {
    can_confirm: true,
    missing_zone_ship_nos: [],
    binding_error_count: 0,
    blocking_errors: [],
    summary: {
      line_count: 1,
      ship_count: 1,
      total_quantity: '6.000',
    },
  },
};

const confirmedPayload = {
  ...readyPayload,
  manifest: { ...readyPayload.manifest, status: 'CONFIRMED' },
  validation: { ...readyPayload.validation, can_confirm: false },
};

function mockList(manifests = []) {
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/inbound/manifests?')) {
      return okJson({ manifests });
    }
    return okJson({});
  });
}

async function parseManifest(payload) {
  api.postForm.mockResolvedValueOnce(okJson(payload));
  const input = document.querySelector('input[type="file"]');
  fireEvent.change(input, {
    target: { files: [new File(['xlsx'], '清单.xlsx')] },
  });
  const submit = screen.getByRole('button', { name: '识别清单' });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await screen.findByRole('heading', { name: /到货清单预览/ });
}

async function renderLoaded() {
  mockList([]);
  render(<ShipyardInbound />);
  await screen.findByText('还没有导过到货清单');
}

describe('ShipyardInbound', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    authState.role = 'SHIPYARD_MANAGER';
    await i18n.changeLanguage('zh-CN');
  });

  it('预览区渲染阻断项，缺区域船号与绑定错误行可见', async () => {
    await renderLoaded();

    await parseManifest(blockedPayload);

    expect(screen.getByText('船号缺少区域配置')).toBeInTheDocument();
    expect(
      screen.getByText('以下船号未配置主入库区域：H9301、H9302'),
    ).toBeInTheDocument();
    expect(screen.getByText('船号绑定不完整')).toBeInTheDocument();
    expect(
      screen.getByText('1 行存在船号/工程号/制作图绑定问题：'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/第 7 行（船号 H9301，制作图 D-9）/),
    ).toBeInTheDocument();
    expect(screen.getAllByText('未配置').length).toBeGreaterThan(0);
  });

  it('can_confirm 为 false 时确认导入按钮禁用', async () => {
    await renderLoaded();
    await parseManifest(blockedPayload);

    expect(
      screen.getByRole('button', { name: '确认导入' }),
    ).toBeDisabled();
  });

  it('点击确认导入调用 confirm 端点并提示成功', async () => {
    await renderLoaded();
    api.post.mockImplementation(() => okJson(confirmedPayload));
    await parseManifest(readyPayload);

    const confirm = screen.getByRole('button', { name: '确认导入' });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/shipyard/inbound/manifests/m-1/confirm',
        {},
      );
    });
    expect(
      await screen.findByText('清单 IN-20261209-001 已确认导入。'),
    ).toBeInTheDocument();
  });

  it('作废必须填原因，填写后才调用 void 端点', async () => {
    await renderLoaded();
    api.post.mockImplementation(() => okJson({
      ...blockedPayload,
      manifest: { ...blockedPayload.manifest, status: 'VOID' },
    }));
    await parseManifest(blockedPayload);

    fireEvent.click(screen.getByRole('button', { name: '作废' }));
    fireEvent.click(screen.getByRole('button', { name: '确认作废' }));

    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByText('请填写作废原因。')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('请填写作废原因'), {
      target: { value: '船厂取消发货' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认作废' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/shipyard/inbound/manifests/m-1/void',
        { reason: '船厂取消发货' },
      );
    });
  });

  it('清单列表渲染预计到货日期', async () => {
    mockList([
      {
        manifest_id: 'm-9',
        manifest_no: 'IN-20261209-009',
        status: 'CONFIRMED',
        expected_arrival_date: '2026-12-20',
        line_count: 3,
        total_quantity: '12.000',
        created_by: 'planner',
        created_at: '2026-12-09T02:03:04Z',
      },
    ]);

    render(<ShipyardInbound />);

    expect(await screen.findByText('2026-12-20')).toBeInTheDocument();
    expect(screen.getByText('IN-20261209-009')).toBeInTheDocument();
    expect(screen.getByText('已确认')).toBeInTheDocument();
  });

  it('识别时按接口契约提交 multipart 字段，成功后清空可选输入', async () => {
    await renderLoaded();
    api.postForm.mockResolvedValueOnce(okJson(readyPayload));

    fireEvent.change(screen.getByLabelText('清单号（可选）'), {
      target: { value: 'IN-20261209-777' },
    });
    fireEvent.change(screen.getByLabelText('厂家（可选）'), {
      target: { value: '江南造船' },
    });
    fireEvent.change(screen.getByLabelText('预计到货日期（可选）'), {
      target: { value: '2026-12-24' },
    });
    const input = document.querySelector('input[type="file"]');
    fireEvent.change(input, {
      target: { files: [new File(['xlsx'], '清单.xlsx')] },
    });
    const submit = screen.getByRole('button', { name: '识别清单' });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);

    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(1));
    const [path, form] = api.postForm.mock.calls[0];
    expect(path).toBe('/shipyard/inbound/manifests/preview');
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('warehouse_id')).toBe('1');
    expect(form.get('manifest_no')).toBe('IN-20261209-777');
    expect(form.get('manufacturer_name')).toBe('江南造船');
    expect(form.get('expected_arrival_date')).toBe('2026-12-24');
    expect(form.get('file')).toBeInstanceOf(File);
    expect(form.get('file').name).toBe('清单.xlsx');

    await screen.findByRole('heading', { name: /到货清单预览/ });
    expect(screen.getByLabelText('清单号（可选）')).toHaveValue('');
    expect(screen.getByLabelText('厂家（可选）')).toHaveValue('');
    expect(screen.getByLabelText('预计到货日期（可选）')).toHaveValue('');
  });

  it('无写权限时上传区不渲染，只读提示可见', async () => {
    authState.role = 'RECEIVER';
    mockList([]);
    render(<ShipyardInbound />);

    expect(
      await screen.findByText('当前账号只能查看到货清单，不能导入或作废。'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '识别清单' })).toBeNull();
    expect(screen.queryByLabelText('清单号（可选）')).toBeNull();
  });
});

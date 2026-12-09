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

const mockRole = vi.hoisted(() => ({ role: 'ADMIN' }));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { role: mockRole.role } }),
}));

import { api } from '../api.js';
import ShipyardOutbound from '../pages/ShipyardOutbound.jsx';

function okJson(data) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(data),
  });
}

const formalManifests = { manifests: [] };
const formalOrders = { orders: [] };

const parsedManifest = {
  manifest_id: 'formal-parsed',
  manifest_no: 'OB-PARSED-001',
  factory_shipment_no: 'CX-PARSED',
  source_file_name: 'parsed.xlsx',
  line_count: 1,
  total_quantity: '4.000',
  status: 'PARSED',
  outbound_order_id: null,
  outbound_order_status: null,
};

const confirmedManifest = {
  ...parsedManifest,
  manifest_id: 'formal-confirmed',
  manifest_no: 'OB-CONFIRMED-002',
  factory_shipment_no: 'CX-CONFIRMED',
  source_file_name: 'confirmed.xlsx',
  status: 'CONFIRMED',
  outbound_order_id: 'order-confirmed',
  outbound_order_status: 'PENDING',
};

function mockFormalManifests(manifests) {
  vi.mocked(api.get).mockImplementation((path) => {
    if (path.startsWith('/shipyard/outbound/formal-manifests?')) {
      return okJson({ manifests });
    }
    if (path.includes('/outbound/orders')) return okJson(formalOrders);
    return okJson({});
  });
}

function formalListCalls() {
  return api.get.mock.calls.filter(
    ([path]) => path.startsWith('/shipyard/outbound/formal-manifests?'),
  ).length;
}

const formalDetail = {
  manifest: {
    manifest_id: 'formal-1',
    manifest_no: 'OB-20261027-001',
    factory_shipment_no: 'CX-20261027-001',
    source_file_name: '正式出库清单.xlsx',
    status: 'PARSED',
    metadata: { sheet_name: '出库清单' },
  },
  lines: [
    {
      line_id: 'formal-line-1',
      source_row_no: '1',
      ship_no: 'H9301',
      engineering_no: 'H9301',
      production_drawing_no: 'D-001',
      material_code: 'MAT-001',
      item_name: '船用支架',
      item_spec: 'S-100',
      demand_quantity: '4.000',
      allocated_quantity: '4.000',
      shortage_quantity: '0.000',
      unit: '件',
      match_status: 'READY',
      expected_tag_suffixes: ['1-1', '1-2'],
      tasks: [
        {
          ticket_id: 'ticket-1',
          ticket_no: 'T-001',
          available_quantity: '4.000',
          location_path_snapshot: 'A 区 / A1',
          tag_suffixes: ['1-1', '1-2'],
        },
      ],
    },
  ],
  order: null,
  validation: {
    blocking_errors: [],
    summary: {
      line_count: 1,
      task_count: 1,
      shortage_line_count: 0,
      total_shortage_quantity: '0.000',
    },
  },
};

function mockPhotoOrder(tasks) {
  const order = {
    outbound_order_id: 'order-photo',
    outbound_order_no: 'OUT-PHOTO',
    factory_shipment_no: 'CX-PHOTO',
    line_count: tasks.length,
    task_count: tasks.length,
    pending_task_count: tasks.length,
    total_required_quantity: '4.000',
    total_fulfilled_quantity: '0.000',
    status: 'PENDING',
  };
  const detail = {
    order: {
      outbound_order_id: 'order-photo',
      outbound_order_no: 'OUT-PHOTO',
      factory_shipment_no: 'CX-PHOTO',
      status: 'PENDING',
    },
    summary: {
      pending_task_count: tasks.length,
      outbound_task_count: 0,
    },
    tasks,
  };
  vi.mocked(api.get).mockImplementation((path) => {
    if (path.includes('/outbound/orders/order-photo')) return okJson(detail);
    if (path.includes('formal-manifests')) return okJson(formalManifests);
    if (path.includes('/outbound/orders')) return okJson({ orders: [order] });
    return okJson({});
  });
}

function photoTask(pallets) {
  return {
    task_id: 'task-photo',
    source_row_no: '1',
    material_code: 'MAT-PHOTO',
    item_name: '带照片托盘',
    item_spec: 'S-2',
    ticket_no: 'TICKET-PHOTO',
    location_path_snapshot: 'B 区 / B1',
    planned_quantity: '2.000',
    expected_tag_suffixes: ['2-1', '2-2'],
    status: 'PENDING',
    confirmation: null,
    pallets,
  };
}

const twoPhotoPallets = [
  {
    pallet_id: 'pallet-a',
    tag_suffix: '2-1',
    batch_no: 'BATCH-A',
    factory_pallet_no: 'FP-A',
    installation_pallet_no: 'IP-A',
    status: 'PENDING',
    photo_id: 'photo-a',
    photo_created_at: '2026-10-27T08:00:00+08:00',
  },
  {
    pallet_id: 'pallet-b',
    tag_suffix: '2-2',
    batch_no: 'BATCH-B',
    factory_pallet_no: 'FP-B',
    installation_pallet_no: 'IP-B',
    status: 'PENDING',
    photo_id: 'photo/b',
    photo_created_at: null,
  },
];

describe('ShipyardOutbound', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRole.role = 'ADMIN';
    vi.mocked(api.get).mockImplementation((path) => {
      if (path.endsWith('/formal-manifests/formal-1')) {
        return okJson(formalDetail);
      }
      if (path.includes('formal-manifests')) return okJson(formalManifests);
      if (path.includes('/outbound/orders')) return okJson(formalOrders);
      return okJson({});
    });
  });

  it('loads only the formal outbound queues', async () => {
    render(<ShipyardOutbound />);

    expect(await screen.findByText('还没有正式出库清单')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(
      '/shipyard/outbound/formal-manifests?warehouse_id=1',
    );
    expect(api.get).toHaveBeenCalledWith(
      '/shipyard/outbound/orders?warehouse_id=1',
    );
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('uploads a formal outbound workbook and shows material identity', async () => {
    vi.mocked(api.postForm).mockResolvedValue({
      ok: true,
      status: 201,
      json: () => Promise.resolve(formalDetail),
    });
    const { container } = render(<ShipyardOutbound />);
    await screen.findByText('导入正式出库清单');

    fireEvent.change(container.querySelector('#shipyard-formal-outbound-file'), {
      target: {
        files: [
          new File(['xlsx'], 'formal.xlsx', {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '识别并匹配库存' }));

    await waitFor(() => {
      expect(api.postForm).toHaveBeenCalledWith(
        '/shipyard/outbound/formal-manifests/preview',
        expect.any(FormData),
      );
    });
    expect(await screen.findByText('MAT-001')).toBeInTheDocument();
    expect(screen.getByText('A 区 / A1')).toBeInTheDocument();
  });

  it('keeps the generated order visible after confirmation', async () => {
    vi.mocked(api.postForm).mockResolvedValue({
      ok: true,
      status: 201,
      json: () => Promise.resolve(formalDetail),
    });
    vi.mocked(api.post).mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        order: {
          outbound_order_id: 'formal-order-1',
          outbound_order_no: 'OUT-FORMAL-1',
          factory_shipment_no: 'CX-20261027-001',
          status: 'PENDING',
        },
        summary: {
          task_count: 1,
          pending_task_count: 1,
          outbound_task_count: 0,
          shortage_line_count: 0,
        },
        tasks: [],
      }),
    });
    const { container } = render(<ShipyardOutbound />);
    await screen.findByText('导入正式出库清单');
    fireEvent.change(container.querySelector('#shipyard-formal-outbound-file'), {
      target: {
        files: [
          new File(['xlsx'], 'formal.xlsx', {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '识别并匹配库存' }));
    fireEvent.click(await screen.findByRole('button', {
      name: '确认并生成正式出库单',
    }));

    expect(await screen.findByText('正式出库单 · OUT-FORMAL-1'))
      .toBeInTheDocument();
  });

  it('does not confirm a preview with blocking errors', async () => {
    vi.mocked(api.postForm).mockResolvedValue({
      ok: true,
      status: 201,
      json: () => Promise.resolve({
        ...formalDetail,
        validation: {
          ...formalDetail.validation,
          blocking_errors: [{
            code: 'BINDING_CONFIGURATION_REQUIRED',
            message: '项目绑定配置缺失',
          }],
        },
      }),
    });
    const { container } = render(<ShipyardOutbound />);
    await screen.findByText('导入正式出库清单');

    fireEvent.change(container.querySelector('#shipyard-formal-outbound-file'), {
      target: {
        files: [
          new File(['xlsx'], 'blocked.xlsx', {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          }),
        ],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '识别并匹配库存' }));

    expect(await screen.findByText('BINDING_CONFIGURATION_REQUIRED'))
      .toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '确认并生成正式出库单' }),
    ).toBeDisabled();
    expect(screen.getByRole('link', { name: '去处理船号与区域绑定' }))
      .toHaveAttribute('href', '/shipyard-settings');
  });

  it('refreshes an open outbound order after field work changes state', async () => {
    let fieldWorkComplete = false;
    const pendingOrder = {
      outbound_order_id: 'order-live',
      outbound_order_no: 'OUT-LIVE',
      factory_shipment_no: 'CX-LIVE',
      line_count: 1,
      task_count: 1,
      pending_task_count: 1,
      total_required_quantity: '4.000',
      total_fulfilled_quantity: '0.000',
      status: 'PENDING',
    };
    const orderDetail = () => ({
      order: {
        outbound_order_id: 'order-live',
        outbound_order_no: 'OUT-LIVE',
        factory_shipment_no: 'CX-LIVE',
        status: fieldWorkComplete ? 'LOADED' : 'PENDING',
      },
      summary: {
        pending_task_count: fieldWorkComplete ? 0 : 1,
        outbound_task_count: fieldWorkComplete ? 1 : 0,
      },
      tasks: [{
        task_id: 'task-live',
        source_row_no: '1',
        material_code: 'MAT-LIVE',
        item_name: '现场物料',
        item_spec: 'S-1',
        ticket_no: 'TICKET-LIVE',
        location_path_snapshot: 'A 区 / A1',
        planned_quantity: '4.000',
        expected_tag_suffixes: ['1-1'],
        status: fieldWorkComplete ? 'OUTBOUND' : 'PENDING',
        confirmation: fieldWorkComplete
          ? {
            outbound_by: 'field-operator',
            outbound_at: '2026-10-27T12:00:00+08:00',
          }
          : null,
      }],
    });
    vi.mocked(api.get).mockImplementation((path) => {
      if (path.includes('/outbound/orders/order-live')) {
        return okJson(orderDetail());
      }
      if (path.includes('formal-manifests')) return okJson(formalManifests);
      if (path.includes('/outbound/orders')) {
        return okJson({ orders: [pendingOrder] });
      }
      return okJson({});
    });

    render(<ShipyardOutbound />);
    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    expect(await screen.findByText('正式出库单 · OUT-LIVE')).toBeInTheDocument();

    fieldWorkComplete = true;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));

    expect(await screen.findByText(/field-operator/)).toBeInTheDocument();
  });

  it('PARSED 清单对写权限角色显示作废，非 PARSED 与只读角色不显示', async () => {
    mockFormalManifests([parsedManifest, confirmedManifest]);
    const { unmount } = render(<ShipyardOutbound />);

    expect(await screen.findByText('OB-PARSED-001')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '作废' })).toHaveLength(1);
    unmount();

    mockRole.role = 'RECEIVER';
    vi.clearAllMocks();
    mockFormalManifests([parsedManifest]);
    render(<ShipyardOutbound />);

    expect(await screen.findByText('OB-PARSED-001')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '作废' })).toBeNull();
  });

  it('作废原因为空时不发请求并在弹窗内提示', async () => {
    mockFormalManifests([parsedManifest]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '作废' }));
    fireEvent.click(screen.getByRole('button', { name: '确认作废' }));

    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByText('请填写作废原因。')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: '作废正式出库清单' }),
    ).toBeInTheDocument();
  });

  it('提交作废带原因，成功后关闭弹窗、刷新清单并提示', async () => {
    mockFormalManifests([parsedManifest]);
    vi.mocked(api.post).mockResolvedValue(okJson({}));
    render(<ShipyardOutbound />);
    await screen.findByText('OB-PARSED-001');
    expect(formalListCalls()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: '作废' }));
    fireEvent.change(screen.getByLabelText('作废原因'), {
      target: { value: '  船厂取消发货  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认作废' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/shipyard/outbound/formal-manifests/formal-parsed/void',
        { reason: '船厂取消发货' },
      );
    });
    await waitFor(() => expect(formalListCalls()).toBe(2));
    expect(
      screen.queryByRole('heading', { name: '作废正式出库清单' }),
    ).toBeNull();
    expect(
      await screen.findByText('清单 OB-PARSED-001 已作废。'),
    ).toBeInTheDocument();
  });

  it('作废冲突显示可读中文，不透传后端原文', async () => {
    mockFormalManifests([parsedManifest]);
    vi.mocked(api.post).mockResolvedValue({
      ok: false,
      status: 409,
      json: () => Promise.resolve({
        error: 'outbound_manifest_state_conflict',
        message: 'manifest is not in PARSED state',
      }),
    });
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '作废' }));
    fireEvent.change(screen.getByLabelText('作废原因'), {
      target: { value: '船厂取消发货' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认作废' }));

    expect(
      await screen.findByText('只有尚未生成出库单的清单可以作废，请刷新后重试。'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/manifest is not in PARSED state/)).toBeNull();
    expect(
      screen.getByRole('heading', { name: '作废正式出库清单' }),
    ).toBeInTheDocument();
  });

  it('有照片托盘的任务显示照片数量按钮，弹窗按托盘渲染图片', async () => {
    mockPhotoOrder([photoTask(twoPhotoPallets)]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    await screen.findByText('正式出库单 · OUT-PHOTO');

    fireEvent.click(screen.getByRole('button', { name: '照片 2' }));

    expect(
      await screen.findByRole('heading', { name: '票货照片' }),
    ).toBeInTheDocument();
    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(2);
    expect(images[0]).toHaveAttribute(
      'src',
      '/api/shipyard/outbound/photos/photo-a',
    );
    expect(images[1]).toHaveAttribute(
      'src',
      '/api/shipyard/outbound/photos/photo%2Fb',
    );
    expect(screen.getByText(/BATCH-A/)).toBeInTheDocument();
  });

  it('无照片任务显示无照片且不显示照片入口', async () => {
    mockPhotoOrder([
      photoTask([
        { ...twoPhotoPallets[0], photo_id: null, photo_created_at: null },
        { ...twoPhotoPallets[1], photo_id: null, photo_created_at: null },
      ]),
    ]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    await screen.findByText('正式出库单 · OUT-PHOTO');

    expect(screen.getByText('无照片')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /照片/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: '票货照片' })).toBeNull();
  });

  it('单张图片加载失败时显示占位且不影响其它照片', async () => {
    mockPhotoOrder([photoTask(twoPhotoPallets)]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    await screen.findByText('正式出库单 · OUT-PHOTO');
    fireEvent.click(screen.getByRole('button', { name: '照片 2' }));
    await screen.findByRole('heading', { name: '票货照片' });

    fireEvent.error(screen.getAllByRole('img')[0]);

    expect(await screen.findByText('图片无法加载')).toBeInTheDocument();
    const remaining = screen.getAllByRole('img');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toHaveAttribute(
      'src',
      '/api/shipyard/outbound/photos/photo%2Fb',
    );
  });

  it('关闭照片弹窗后重新打开会重置失败占位', async () => {
    mockPhotoOrder([photoTask(twoPhotoPallets)]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    await screen.findByText('正式出库单 · OUT-PHOTO');
    fireEvent.click(screen.getByRole('button', { name: '照片 2' }));
    await screen.findByRole('heading', { name: '票货照片' });
    fireEvent.error(screen.getAllByRole('img')[0]);
    expect(await screen.findByText('图片无法加载')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('heading', { name: '票货照片' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '照片 2' }));
    expect(
      await screen.findByRole('heading', { name: '票货照片' }),
    ).toBeInTheDocument();
    expect(screen.queryByText('图片无法加载')).toBeNull();
    expect(screen.getAllByRole('img')).toHaveLength(2);
  });

  it('混合托盘中只有带照片的托盘计入照片数量', async () => {
    mockPhotoOrder([
      photoTask([
        twoPhotoPallets[0],
        { ...twoPhotoPallets[1], photo_id: null, photo_created_at: null },
      ]),
    ]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    await screen.findByText('正式出库单 · OUT-PHOTO');

    fireEvent.click(screen.getByRole('button', { name: '照片 1' }));
    await screen.findByRole('heading', { name: '票货照片' });

    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(1);
    expect(images[0]).toHaveAttribute(
      'src',
      '/api/shipyard/outbound/photos/photo-a',
    );
  });

  it('切换到另一个任务的照片弹窗会清空失败占位', async () => {
    const secondTask = {
      ...photoTask([
        {
          ...twoPhotoPallets[0],
          pallet_id: 'pallet-c',
          tag_suffix: '3-1',
          photo_id: 'photo-c',
        },
      ]),
      task_id: 'task-photo-b',
      source_row_no: '2',
      material_code: 'MAT-PHOTO-B',
      ticket_no: 'TICKET-PHOTO-B',
    };
    mockPhotoOrder([photoTask(twoPhotoPallets), secondTask]);
    render(<ShipyardOutbound />);

    fireEvent.click(await screen.findByRole('button', { name: '查看任务' }));
    await screen.findByText('正式出库单 · OUT-PHOTO');

    fireEvent.click(screen.getByRole('button', { name: '照片 2' }));
    await screen.findByRole('heading', { name: '票货照片' });
    fireEvent.error(screen.getAllByRole('img')[0]);
    expect(await screen.findByText('图片无法加载')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('heading', { name: '票货照片' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '照片 1' }));
    await screen.findByRole('heading', { name: '票货照片' });
    expect(screen.queryByText('图片无法加载')).toBeNull();
    const images = screen.getAllByRole('img');
    expect(images).toHaveLength(1);
    expect(images[0]).toHaveAttribute(
      'src',
      '/api/shipyard/outbound/photos/photo-c',
    );
  });
});

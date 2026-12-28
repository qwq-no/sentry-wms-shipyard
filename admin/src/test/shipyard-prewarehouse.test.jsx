import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    postForm: vi.fn(),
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

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouse from '../pages/ShipyardPrewarehouse.jsx';

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(data, status = 400) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve(data),
  });
}

const GROUP_UNRECEIVED = {
  group_id: '11111111-1111-1111-1111-111111111111',
  ship_no: 'H135-UNRECEIVED',
  pallet_no: 'P-UNRECEIVED',
  item_count: 2,
  listed_quantity_total: '10.0000',
  actual_quantity_total: null,
  inventory_quantity_total: null,
  difference_quantity_total: null,
  storage_location: 'EXCEL-UNRECEIVED',
  actual_storage_location: null,
};

const GROUP_RECEIVED = {
  group_id: '22222222-2222-2222-2222-222222222222',
  ship_no: 'H135-RECEIVED',
  pallet_no: 'P-RECEIVED',
  item_count: 1,
  listed_quantity_total: '10.0000',
  actual_quantity_total: '8.0000',
  inventory_quantity_total: '8.0000',
  difference_quantity_total: '2.0000',
  storage_location: 'EXCEL-RECEIVED',
  actual_storage_location: 'A-01 / RACK-1',
};

const GROUP_ZERO = {
  group_id: '33333333-3333-3333-3333-333333333333',
  ship_no: 'H135-ZERO',
  pallet_no: 'P-ZERO',
  item_count: 1,
  listed_quantity_total: '0.0000',
  actual_quantity_total: '0.0000',
  inventory_quantity_total: '0.0000',
  difference_quantity_total: '0.0000',
  storage_location: 'EXCEL-ZERO',
  actual_storage_location: 'Z-01',
};

const DETAIL_UNRECEIVED = {
  pallet_group: {
    ...GROUP_UNRECEIVED,
    source_import: {
      file_name: 'unreceived-135.xlsx',
      sheet_name: '交货明细',
      header_row_no: 3,
      accepted_row_count: 2,
      skipped_no_pallet_count: 1,
      imported_by: 'demo_shipyard_manager',
      imported_at: '2026-12-24T10:00:00',
    },
  },
  items: [
    {
      item_id: 'item-unreceived',
      source_row_no: 4,
      drawing_no: 'D-UNREC',
      item_name: '待收物资',
      unit: '件',
      listed_quantity: '10.0000',
      actual_quantity: null,
      difference_quantity: null,
      outbound_quantity: '0.0000',
      inventory_quantity: null,
    },
  ],
  receipt: null,
};

const DETAIL_RECEIVED = {
  pallet_group: {
    ...GROUP_RECEIVED,
    source_import: {
      file_name: 'received-135.xlsx',
      sheet_name: '收货明细',
      header_row_no: 2,
      accepted_row_count: 1,
      skipped_no_pallet_count: 0,
      imported_by: 'demo_shipyard_manager',
      imported_at: '2026-12-24T11:00:00',
    },
  },
  items: [
    {
      item_id: 'item-received',
      source_row_no: 7,
      drawing_no: 'D-REC',
      item_name: '已收物资',
      unit: '件',
      listed_quantity: '10.0000',
      actual_quantity: '8.0000',
      difference_quantity: '2.0000',
      outbound_quantity: '0.0000',
      inventory_quantity: '8.0000',
    },
  ],
  receipt: {
    receipt_id: 'receipt-135',
    received_by: 'receiver-135',
    received_at: '2026-12-24T12:30:00',
    note: '复核无误',
    actual_storage_location: 'A-01 / RACK-1',
  },
};

const DETAIL_BY_ID = {
  [GROUP_UNRECEIVED.group_id]: DETAIL_UNRECEIVED,
  [GROUP_RECEIVED.group_id]: DETAIL_RECEIVED,
};

let listRows;
let totalOverride;
let detailById;
let currentLocation;
let navigateHistory;

function RouterProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    currentLocation = location;
    navigateHistory = navigate;
  }, [location, navigate]);
  return null;
}

function pageTree(initialEntry = '/shipyard-prewarehouse') {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <RouterProbe />
      <ShipyardPrewarehouse />
    </MemoryRouter>
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'ADMIN' };
  listRows = [GROUP_UNRECEIVED, GROUP_RECEIVED];
  totalOverride = null;
  detailById = DETAIL_BY_ID;
  await i18n.changeLanguage('zh-CN');

  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/prewarehouse/pallet-groups?')) {
      const params = new URLSearchParams(path.split('?')[1]);
      const offset = Number(params.get('offset') || 0);
      const limit = Number(params.get('limit') || 50);
      return okJson({
        pallet_groups: listRows.slice(offset, offset + limit),
        total: totalOverride ?? listRows.length,
        limit,
        offset,
      });
    }
    if (path.startsWith('/shipyard/prewarehouse/pallet-groups/')) {
      const id = path.split('/').pop();
      if (detailById[id]) return okJson(detailById[id]);
      return errorJson({ error: 'prewarehouse_pallet_not_found' }, 404);
    }
    if (path.startsWith('/shipyard/prewarehouse/imports?')) {
      return okJson({ items: [], total: 0, limit: 50, offset: 0 });
    }
    return okJson({});
  });
  api.postForm.mockResolvedValue(okJson({
    pallet_group_count: 0,
    item_count: 0,
    skipped_no_pallet: { count: 0, rows: [] },
  }, 201));
});

function listCalls() {
  return api.get.mock.calls.filter(([path]) => (
    path.startsWith('/shipyard/prewarehouse/pallet-groups?')
  ));
}

function importFile(name = '交付明细-135.xlsx') {
  return new File(['xlsx-bytes'], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
}

function chooseImportFile(dialog, name) {
  fireEvent.change(within(dialog).getByLabelText('交货明细文件（.xlsx）'), {
    target: { files: [importFile(name)] },
  });
}

async function renderWithRows() {
  render(pageTree());
  await screen.findByText('P-UNRECEIVED');
}

test('列表带当前仓库和固定分页参数，翻页与切换仓库后重新加载', async () => {
  totalOverride = 52;
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/prewarehouse/pallet-groups?')) {
      const params = new URLSearchParams(path.split('?')[1]);
      const offset = Number(params.get('offset') || 0);
      return okJson({
        pallet_groups: offset === 50 ? [GROUP_RECEIVED] : [GROUP_UNRECEIVED],
        total: 52,
        limit: 50,
        offset,
      });
    }
    if (path.startsWith('/shipyard/prewarehouse/imports?')) {
      return okJson({ items: [], total: 0, limit: 50, offset: 0 });
    }
    return okJson({});
  });

  const view = render(pageTree());
  await screen.findByText('P-UNRECEIVED');
  expect(api.get).toHaveBeenCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=0',
  );
  expect(screen.getByText('第 1 / 2 页（共 52 条）')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=50',
  ));
  await screen.findByText('P-RECEIVED');
  expect(screen.getByText('第 2 / 2 页（共 52 条）')).toBeInTheDocument();

  warehouseState.warehouseId = 2;
  listRows = [];
  totalOverride = null;
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/prewarehouse/pallet-groups?')) {
      return okJson({ pallet_groups: [], total: 0, limit: 50, offset: 0 });
    }
    if (path.startsWith('/shipyard/prewarehouse/imports?')) {
      return okJson({ items: [], total: 0, limit: 50, offset: 0 });
    }
    return okJson({});
  });
  view.rerender(pageTree());
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=2&limit=50&offset=0',
  ));
  await screen.findByText('还没有前置仓到货托盘组 → 点击「导入交货明细」导入第一份交货明细。');
});

test('实际库位筛选传给后端并回到第一页，同步 URL、筛选空态与清除恢复', async () => {
  totalOverride = 120;
  await renderWithRows();
  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=50',
  ));

  listRows = [];
  totalOverride = null;
  const input = screen.getByLabelText('实际库位');
  fireEvent.change(input, { target: { value: '  A-01 / RACK-1  ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));

  const filteredPath = '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=0&actual_storage_location=A-01+%2F+RACK-1';
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(filteredPath));
  expect(currentLocation.search).toBe(
    '?actual_storage_location=A-01+%2F+RACK-1',
  );
  expect(listCalls()).toHaveLength(3);
  expect(await screen.findByText(
    '当前实际库位没有匹配的托盘组 → 清除筛选或换一个实际库位再试。',
  )).toBeInTheDocument();

  listRows = [GROUP_RECEIVED];
  fireEvent.click(screen.getByRole('button', { name: '清除' }));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=0',
  ));
  expect(input).toHaveValue('');
  expect(currentLocation.search).toBe('');
  expect(await screen.findByText('P-RECEIVED')).toBeInTheDocument();
});

test('到货页从 URL 初始化筛选，翻页保留筛选，返回恢复上一筛选并重新请求', async () => {
  totalOverride = 120;
  const firstLocation = 'A-01 / RACK-1';
  const firstQuery = new URLSearchParams({
    actual_storage_location: firstLocation,
  }).toString();
  render(pageTree(`/shipyard-prewarehouse?${firstQuery}`));
  await screen.findByText('P-UNRECEIVED');

  const firstPath = `/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=0&actual_storage_location=A-01+%2F+RACK-1`;
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(firstPath));
  const input = screen.getByLabelText('实际库位');
  expect(input).toHaveValue(firstLocation);
  expect(new URLSearchParams(currentLocation.search).get('actual_storage_location'))
    .toBe(firstLocation);
  expect(await screen.findByText('第 1 / 3 页（共 120 条）')).toBeInTheDocument();

  fireEvent.change(input, { target: { value: '  B-02  ' } });
  fireEvent.click(screen.getByRole('button', { name: '筛选' }));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=0&actual_storage_location=B-02',
  ));
  expect(input).toHaveValue('B-02');
  expect(new URLSearchParams(currentLocation.search).get('actual_storage_location'))
    .toBe('B-02');

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(
    '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=50&offset=50&actual_storage_location=B-02',
  ));
  expect(new URLSearchParams(currentLocation.search).get('actual_storage_location'))
    .toBe('B-02');

  act(() => {
    navigateHistory(-1);
  });
  await waitFor(() => expect(
    new URLSearchParams(currentLocation.search).get('actual_storage_location'),
  ).toBe(firstLocation));
  await waitFor(() => expect(api.get).toHaveBeenLastCalledWith(firstPath));
  expect(input).toHaveValue(firstLocation);
  expect(screen.getByText('第 1 / 3 页（共 120 条）')).toBeInTheDocument();
  expect(api.get.mock.calls.some(([path]) => (
    path.includes('actual_storage_location=A-01+%2F+RACK-1')
    && path.includes('offset=50')
  ))).toBe(false);
});

test('列表仅显示应收/实收，null 显示为 —、0 显示为 0，且不显示差异、库存或 Excel 来源库位', async () => {
  listRows = [GROUP_UNRECEIVED, GROUP_RECEIVED, GROUP_ZERO];
  await renderWithRows();

  const listHeaders = within(screen.getByTestId('prewarehouse-pallet-groups-section'))
    .getAllByRole('columnheader')
    .map((cell) => cell.textContent);
  expect(listHeaders).toEqual([
    '工程号（船号）',
    '托盘号',
    '实际库位',
    '物资条数',
    '应收 / 实收合计',
    '操作',
  ]);
  expect(listHeaders).not.toEqual(expect.arrayContaining(['差异 / 库存合计']));
  expect(document.querySelector('.data-table')).not.toHaveTextContent(/差异|库存|累计出库/);

  const nullRow = screen.getByText('P-UNRECEIVED').closest('tr');
  expect(within(nullRow).getByText('未实收')).toBeInTheDocument();
  const nullText = nullRow.textContent.replace(/\s+/g, ' ');
  expect(nullText).toContain('应收 10');
  expect(nullText).toContain('实收 —');
  expect(nullText).not.toMatch(/差异|库存|累计出库/);
  expect(screen.queryByText('EXCEL-UNRECEIVED')).toBeNull();

  const receivedRow = screen.getByText('P-RECEIVED').closest('tr');
  expect(receivedRow).toHaveTextContent('应收 10');
  expect(receivedRow).toHaveTextContent('实收 8');
  expect(receivedRow).not.toHaveTextContent(/差异|库存|累计出库/);

  const zeroRow = screen.getByText('P-ZERO').closest('tr');
  const zeroCells = within(zeroRow).getAllByRole('cell');
  expect(zeroCells).toHaveLength(6);
  expect(zeroCells[4]).toHaveTextContent('应收 0');
  expect(zeroCells[4]).toHaveTextContent('实收 0');
  expect(zeroRow).not.toHaveTextContent(/差异|库存|累计出库/);
  expect(within(zeroRow).getByText('Z-01')).toBeInTheDocument();
  expect(screen.queryByText('EXCEL-ZERO')).toBeNull();
});

test('详情摘要与明细只展示应收/实收和业务信息，不展示差异、库存、累计出库或导入来源', async () => {
  await renderWithRows();

  fireEvent.click(screen.getByText('P-UNRECEIVED').closest('tr'));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(
    `/shipyard/prewarehouse/pallet-groups/${GROUP_UNRECEIVED.group_id}`,
  ));
  let dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('D-UNREC');
  expect(within(dialog).getByText('H135-UNRECEIVED')).toBeInTheDocument();
  expect(within(dialog).getAllByText('未实收').length).toBeGreaterThanOrEqual(2);
  expect(within(dialog).getByTestId('prewarehouse-not-received')).toHaveTextContent('未实收');
  expect(within(dialog).queryByRole('button', { name: /编辑|保存|删除/ })).toBeNull();
  expect(dialog).not.toHaveTextContent('只读来源');
  expect(dialog).not.toHaveTextContent('来源行号');
  expect(dialog).not.toHaveTextContent('来源文件');
  expect(dialog).not.toHaveTextContent('工作表');
  expect(within(dialog).queryByText('unreceived-135.xlsx')).toBeNull();
  expect(dialog).not.toHaveTextContent(/差异|库存|累计出库/);
  expect(within(dialog).getByText('应收数量合计').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('10');
  expect(within(dialog).getByText('实收数量合计').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('—');
  const unreceivedTable = within(dialog).getByTestId('prewarehouse-items-table');
  expect(within(unreceivedTable).getAllByRole('columnheader').map((cell) => cell.textContent))
    .toEqual(['图号', '物资名称', '单位', '应收数量', '实收数量']);
  const unreceivedItem = within(unreceivedTable).getByText('D-UNREC').closest('tr');
  expect(within(unreceivedItem).getAllByRole('cell').map((cell) => cell.textContent))
    .toEqual(['D-UNREC', '待收物资', '件', '10', '—']);

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  fireEvent.click(screen.getByText('P-RECEIVED').closest('tr'));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('receiver-135');
  expect(within(dialog).getByText('复核无误')).toBeInTheDocument();
  expect(within(dialog).getAllByText('A-01 / RACK-1').length).toBeGreaterThanOrEqual(2);
  expect(dialog).not.toHaveTextContent('只读来源');
  expect(dialog).not.toHaveTextContent('来源行号');
  expect(dialog).not.toHaveTextContent('来源文件');
  expect(dialog).not.toHaveTextContent('工作表');
  expect(within(dialog).queryByText('received-135.xlsx')).toBeNull();
  expect(within(dialog).queryByText('收货明细')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-not-received')).toBeNull();
  expect(dialog).not.toHaveTextContent(/差异|库存|累计出库/);
  expect(within(dialog).getByText('应收数量合计').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('10');
  expect(within(dialog).getByText('实收数量合计').closest('.prewarehouse-detail-field'))
    .toHaveTextContent('8');
  const receivedTable = within(dialog).getByTestId('prewarehouse-items-table');
  expect(within(receivedTable).getAllByRole('columnheader').map((cell) => cell.textContent))
    .toEqual(['图号', '物资名称', '单位', '应收数量', '实收数量']);
  const receivedItem = within(receivedTable).getByText('D-REC').closest('tr');
  expect(within(receivedItem).getAllByRole('cell').map((cell) => cell.textContent))
    .toEqual(['D-REC', '已收物资', '件', '10', '8']);
});

test('导入成功关闭浮窗、展示托盘组与待实收货池数量、提供只读入口并刷新当前列表', async () => {
  await renderWithRows();
  expect(listCalls()).toHaveLength(1);
  expect(api.postForm).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('button', { name: '导入', exact: true })).toBeDisabled();
  chooseImportFile(dialog, '交付明细-135.xlsx');
  expect(within(dialog).getByTestId('prewarehouse-import-file-name'))
    .toHaveTextContent('交付明细-135.xlsx');

  api.postForm.mockResolvedValueOnce(okJson({
    pallet_group_count: 2,
    item_count: 4,
    pool_count: 1,
    pool_line_count: 2,
    skipped_no_pallet: {
      count: 1,
      rows: [{
        row_no: 9,
        reason: 'NO_PALLET',
        ship_no: 'H-SKIP',
        pallet_no: null,
        drawing_no: 'D-SKIP',
        item_name: '无托物资',
        listed_quantity: '4.0000',
      }],
    },
  }, 201));
  fireEvent.click(within(dialog).getByRole('button', { name: '导入', exact: true }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.postForm).toHaveBeenCalledTimes(1);
  const [path, form] = api.postForm.mock.calls[0];
  expect(path).toBe('/shipyard/prewarehouse/imports');
  expect(form.get('warehouse_id')).toBe('1');
  expect(form.get('file').name).toBe('交付明细-135.xlsx');
  expect(form.get('sheet_name')).toBeNull();

  const notice = await screen.findByTestId('prewarehouse-import-notice');
  const noticeText = notice.textContent.replace(/\s+/g, ' ');
  expect(noticeText).toContain(
    '导入完成：2 个托盘组、4 条物资；1 个同名货池、2 条待实收行。',
  );
  expect(noticeText).not.toContain('跳过无托盘');
  expect(noticeText).not.toContain('未写入');
  expect(noticeText).not.toContain('H-SKIP');
  expect(noticeText).not.toContain('无托物资');
  expect(within(notice).queryByRole('link', { name: '查看待实收同名货池' })).toBeNull();
  expect(within(notice).queryByTestId('prewarehouse-pools-link')).toBeNull();

  await waitFor(() => expect(listCalls()).toHaveLength(2));
  expect(screen.getByText('P-UNRECEIVED')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  const reopened = screen.getByRole('dialog');
  expect(within(reopened).getByTestId('prewarehouse-import-file-name'))
    .toHaveTextContent('尚未选择文件');
});

test('多业务工作表时保留文件，取消后再次打开仍可选表并带 sheet_name 重提', async () => {
  await renderWithRows();
  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  let dialog = screen.getByRole('dialog');
  chooseImportFile(dialog, '多表交货明细.xlsx');
  api.postForm.mockResolvedValueOnce(errorJson({
    error: 'prewarehouse_sheet_selection_required',
    message: '存在多个可见的业务工作表，请指定 sheet_name 后重新导入',
    candidate_sheets: ['汇总表', '交货明细'],
  }, 422));
  fireEvent.click(within(dialog).getByRole('button', { name: '导入', exact: true }));

  expect(await within(dialog).findByText(
    '检测到多个可见的业务工作表 → 请选择一个工作表后重新导入。',
  )).toBeInTheDocument();
  expect(api.postForm).toHaveBeenCalledTimes(1);
  expect(within(dialog).getByTestId('prewarehouse-import-file-name'))
    .toHaveTextContent('多表交货明细.xlsx');
  expect(within(dialog).getByRole('option', { name: '汇总表' })).toBeInTheDocument();
  expect(within(dialog).getByRole('option', { name: '交货明细' })).toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByTestId('prewarehouse-import-file-name'))
    .toHaveTextContent('多表交货明细.xlsx');
  expect(within(dialog).getByRole('option', { name: '交货明细' })).toBeInTheDocument();

  fireEvent.click(within(dialog).getByRole('button', { name: '按所选工作表导入' }));
  expect(await within(dialog).findByText(
    '请选择一个业务工作表 → 选择后再导入。',
  )).toBeInTheDocument();
  expect(api.postForm).toHaveBeenCalledTimes(1);

  fireEvent.change(within(dialog).getByLabelText('工作表'), {
    target: { value: '交货明细' },
  });
  api.postForm.mockResolvedValueOnce(okJson({
    pallet_group_count: 1,
    item_count: 1,
    skipped_no_pallet: { count: 0, rows: [] },
  }, 201));
  fireEvent.click(within(dialog).getByRole('button', { name: '按所选工作表导入' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.postForm).toHaveBeenCalledTimes(2);
  const [, form] = api.postForm.mock.calls[1];
  expect(form.get('warehouse_id')).toBe('1');
  expect(form.get('file').name).toBe('多表交货明细.xlsx');
  expect(form.get('sheet_name')).toBe('交货明细');
  expect(api.postForm.mock.calls[0][1].get('sheet_name')).toBeNull();
  expect(await screen.findByTestId('prewarehouse-import-notice'))
    .toHaveTextContent('导入完成：1 个托盘组、1 条物资；0 个同名货池、0 条待实收行。');
});

test('多业务表重提普通失败后保留候选与已选 sheet，改选后可直接重试', async () => {
  await renderWithRows();
  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  const dialog = screen.getByRole('dialog');
  chooseImportFile(dialog, '多表重试.xlsx');
  api.postForm.mockResolvedValueOnce(errorJson({
    error: 'prewarehouse_sheet_selection_required',
    message: '存在多个可见的业务工作表，请指定 sheet_name 后重新导入',
    candidate_sheets: ['汇总表', '交货明细'],
  }, 422));
  fireEvent.click(within(dialog).getByRole('button', { name: '导入', exact: true }));
  expect(await within(dialog).findByText(
    '检测到多个可见的业务工作表 → 请选择一个工作表后重新导入。',
  )).toBeInTheDocument();

  fireEvent.change(within(dialog).getByLabelText('工作表'), {
    target: { value: '交货明细' },
  });
  api.postForm.mockResolvedValueOnce(errorJson({
    error: 'duplicate_prewarehouse_import',
    message: '该交货明细文件已在本仓导入，不能重复建立托盘组或物资明细',
  }, 409));
  fireEvent.click(within(dialog).getByRole('button', { name: '按所选工作表导入' }));
  expect(await within(dialog).findByText(
    '该交货明细文件已在本仓导入 → 请更换文件。',
  )).toBeInTheDocument();

  expect(api.postForm).toHaveBeenCalledTimes(2);
  expect(api.postForm.mock.calls[1][1].get('sheet_name')).toBe('交货明细');
  expect(within(dialog).getByTestId('prewarehouse-import-file-name'))
    .toHaveTextContent('多表重试.xlsx');
  expect(within(dialog).getByRole('option', { name: '汇总表' })).toBeInTheDocument();
  expect(within(dialog).getByLabelText('工作表')).toHaveValue('交货明细');
  expect(within(dialog).getByRole('button', { name: '按所选工作表导入' })).toBeEnabled();

  fireEvent.change(within(dialog).getByLabelText('工作表'), {
    target: { value: '汇总表' },
  });
  api.postForm.mockResolvedValueOnce(okJson({
    pallet_group_count: 1,
    item_count: 1,
    skipped_no_pallet: { count: 0, rows: [] },
  }, 201));
  fireEvent.click(within(dialog).getByRole('button', { name: '按所选工作表导入' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.postForm).toHaveBeenCalledTimes(3);
  const [, retryForm] = api.postForm.mock.calls[2];
  expect(retryForm.get('file').name).toBe('多表重试.xlsx');
  expect(retryForm.get('sheet_name')).toBe('汇总表');
  expect(await screen.findByTestId('prewarehouse-import-notice'))
    .toHaveTextContent('导入完成：1 个托盘组、1 条物资；0 个同名货池、0 条待实收行。');
});

test('导入失败展示后端摘要与诊断，不清已选文件、不刷新或清空列表', async () => {
  await renderWithRows();
  expect(listCalls()).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  const dialog = screen.getByRole('dialog');
  chooseImportFile(dialog, '重复或冲突.xlsx');

  api.postForm.mockResolvedValueOnce(errorJson({
    error: 'duplicate_prewarehouse_import',
    message: '该交货明细文件已在本仓导入，不能重复建立托盘组或物资明细',
  }, 409));
  fireEvent.click(within(dialog).getByRole('button', { name: '导入', exact: true }));
  expect(await within(dialog).findByText(
    '该交货明细文件已在本仓导入 → 请更换文件。',
  )).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-import-file-name'))
    .toHaveTextContent('重复或冲突.xlsx');
  expect(screen.getByText('P-UNRECEIVED')).toBeInTheDocument();
  expect(listCalls()).toHaveLength(1);

  api.postForm.mockResolvedValueOnce(errorJson({
    error: 'prewarehouse_pallet_conflict',
    message: '导入会与已有托盘组冲突，整批未写入',
    diagnostics: [{
      code: 'PALLET_ALREADY_EXISTS',
      row_no: 7,
      ship_no: 'H135-UNRECEIVED',
      pallet_no: 'P-CONFLICT',
      message: '同仓该工程号（船号）+托盘号已有托盘组',
    }],
  }, 409));
  fireEvent.click(within(dialog).getByRole('button', { name: '导入', exact: true }));
  expect(await within(dialog).findByText(
    '导入会与已有托盘组冲突，整批未写入 → 请检查托盘号后重试。',
  )).toBeInTheDocument();
  expect(within(dialog).getByText('诊断（共 1 条）')).toBeInTheDocument();
  expect(within(dialog).getByText(/同仓该工程号（船号）\+托盘号已有托盘组/))
    .toBeInTheDocument();
  expect(within(dialog).getByText('第 7 行', { exact: false }))
    .toBeInTheDocument();
  expect(listCalls()).toHaveLength(1);
  expect(screen.getByText('P-UNRECEIVED')).toBeInTheDocument();
  expect(screen.queryByTestId('prewarehouse-import-notice')).toBeNull();

  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByText('P-UNRECEIVED')).toBeInTheDocument();
});

test.each([
  ['ADMIN', '还没有前置仓到货托盘组 → 点击「导入交货明细」导入第一份交货明细。', true],
  ['SHIPYARD_MANAGER', '还没有前置仓到货托盘组 → 点击「导入交货明细」导入第一份交货明细。', true],
  ['VIEWER', '当前仓库还没有前置仓到货托盘组 → 请联系主管导入交货明细。', false],
  ['RECEIVER', '当前仓库还没有前置仓到货托盘组 → 请联系主管导入交货明细。', false],
])('空态按角色提示，%s 的导入入口可见性为 %s', async (role, emptyText, canImport) => {
  authState.user = { role };
  listRows = [];
  render(pageTree());
  expect(await screen.findByText(emptyText)).toBeInTheDocument();
  const importButton = screen.queryByRole('button', { name: '导入交货明细' });
  if (canImport) {
    expect(importButton).toBeInTheDocument();
  } else {
    expect(importButton).toBeNull();
  }
});

test('未选择仓库时提示先选仓且不请求列表', () => {
  warehouseState.warehouseId = null;
  render(pageTree());
  expect(screen.getByRole('heading', { name: '前置仓到货' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(api.get).not.toHaveBeenCalled();
});

test('列表加载失败显示可理解提示，重试后恢复', async () => {
  let groupsAttempt = 0;
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/prewarehouse/pallet-groups?')) {
      groupsAttempt += 1;
      if (groupsAttempt === 1) return errorJson({ error: 'temporary_failure' }, 500);
      return okJson({
        pallet_groups: [GROUP_RECEIVED],
        total: 1,
        limit: 50,
        offset: 0,
      });
    }
    if (path.startsWith('/shipyard/prewarehouse/imports?')) {
      return okJson({ items: [], total: 0, limit: 50, offset: 0 });
    }
    return okJson({});
  });
  render(pageTree());
  expect(await screen.findByText(
    '前置仓到货加载失败 → 请点击「重试」再试。',
  )).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('P-RECEIVED')).toBeInTheDocument();
  expect(screen.queryByText('前置仓到货加载失败 → 请点击「重试」再试。')).toBeNull();
});

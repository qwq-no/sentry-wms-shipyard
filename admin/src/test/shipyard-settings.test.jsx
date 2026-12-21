import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: 1 }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardSettings from '../pages/ShipyardSettings.jsx';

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

const BINDING = {
  binding_id: 11,
  ship_no: 'HS-1',
  engineering_no: 'ENG-1',
  production_drawing_no: 'DWG-1',
  manufacturer_name: '船厂一',
  effective_from: '2026-12-21T08:00:00Z',
  status: 'ACTIVE',
};

const MAPPING = {
  mapping_id: 21,
  bin_id: 1,
  location_path: 'A 区 / A1',
  ship_no: 'HS-1',
  is_primary: true,
  effective_from: '2026-12-20T09:30:00Z',
  status: 'ACTIVE',
};

const LOCATIONS = [
  {
    bin_id: 1,
    zone_code: 'A',
    zone_name: 'A 区',
    location_path: 'A 区 / A1',
  },
  {
    bin_id: 2,
    zone_code: 'A',
    zone_name: 'A 区',
    location_path: 'A 区 / A2',
  },
];

let bindingRows;
let mappingRows;

beforeEach(async () => {
  vi.clearAllMocks();
  bindingRows = [{ ...BINDING }];
  mappingRows = [{ ...MAPPING }];
  await i18n.changeLanguage('zh-CN');
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/bindings')) {
      return okJson({ bindings: bindingRows });
    }
    if (path.startsWith('/shipyard/zone-mappings')) {
      return okJson({ mappings: mappingRows });
    }
    if (path.startsWith('/shipyard/zone-mapping-options')) {
      return okJson({ locations: LOCATIONS });
    }
    return okJson({});
  });
  api.post.mockResolvedValue(okJson({}));
  api.put.mockResolvedValue(okJson({}));
});

async function renderPage() {
  render(<ShipyardSettings />);
  await screen.findByText('DWG-1');
}

function sectionByTitle(title) {
  return screen.getByRole('heading', { name: title }).closest('section');
}

function dialog() {
  return screen.getByRole('dialog');
}

function field(scope, label) {
  return within(scope).getByLabelText(label);
}

test('列表不再内嵌表单，新增打开空白浮窗且取消丢弃输入', async () => {
  await renderPage();

  const bindingSection = sectionByTitle('全局船号 / 工程号 / 制作图绑定');
  const mappingSection = sectionByTitle('区域 / 船号定置');
  expect(document.querySelector('.shipyard-settings-form')).toBeNull();
  expect(within(bindingSection).queryByRole('textbox')).toBeNull();
  expect(within(mappingSection).queryByRole('textbox')).toBeNull();
  expect(within(bindingSection).getByRole('button', { name: '新增绑定' })).toBeInTheDocument();
  expect(within(mappingSection).getByRole('button', { name: '新增定置' })).toBeInTheDocument();

  fireEvent.click(within(bindingSection).getByRole('button', { name: '新增绑定' }));
  expect(within(dialog()).getByRole('heading', { name: '新增绑定' })).toBeInTheDocument();
  const shipNo = field(dialog(), '船号');
  expect(shipNo).toHaveValue('');
  fireEvent.change(shipNo, { target: { value: 'DRAFT-ONLY' } });
  fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('dialog')).toBeNull();

  fireEvent.click(within(bindingSection).getByRole('button', { name: '新增绑定' }));
  expect(field(dialog(), '船号')).toHaveValue('');
  expect(api.post).not.toHaveBeenCalled();
});

test('编辑绑定回填字段，保存成功后关窗刷新列表并提示', async () => {
  await renderPage();
  const row = screen.getByText('DWG-1').closest('tr');
  fireEvent.click(within(row).getByRole('button', { name: '编辑' }));

  const modal = dialog();
  expect(within(modal).getByRole('heading', { name: '编辑绑定' })).toBeInTheDocument();
  expect(field(modal, '船号')).toHaveValue('HS-1');
  expect(field(modal, '工程号')).toHaveValue('ENG-1');
  expect(field(modal, '制作图编号')).toHaveValue('DWG-1');
  expect(field(modal, '厂家')).toHaveValue('船厂一');
  expect(field(modal, '生效时间')).not.toHaveValue('');

  fireEvent.change(field(modal, '厂家'), { target: { value: '船厂一-更新' } });
  fireEvent.click(within(modal).getByRole('button', { name: '保存修改' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.put).toHaveBeenCalledWith('/shipyard/bindings/11', {
    ship_no: 'HS-1',
    engineering_no: 'ENG-1',
    production_drawing_no: 'DWG-1',
    manufacturer_name: '船厂一-更新',
    effective_from: '2026-12-21T08:00:00.000Z',
  });
  expect(screen.getByText('船号绑定已更新')).toBeInTheDocument();
  await waitFor(() => {
    const bindingLoads = api.get.mock.calls.filter(
      ([path]) => path === '/shipyard/bindings?active_only=false',
    );
    expect(bindingLoads).toHaveLength(2);
  });
});

test('保存失败时错误留在浮窗内且保留输入', async () => {
  await renderPage();
  api.post.mockResolvedValue(
    errorJson({ message: '配置与现有生效区间或唯一规则冲突' }, 409),
  );

  fireEvent.click(
    within(sectionByTitle('全局船号 / 工程号 / 制作图绑定'))
      .getByRole('button', { name: '新增绑定' }),
  );
  fireEvent.change(field(dialog(), '船号'), { target: { value: 'HS-CONFLICT' } });
  fireEvent.change(field(dialog(), '厂家'), { target: { value: '冲突厂' } });
  fireEvent.click(within(dialog()).getByRole('button', { name: '新增绑定' }));

  await waitFor(() => {
    expect(within(dialog()).getByRole('alert')).toHaveTextContent(
      '配置与现有生效区间或唯一规则冲突',
    );
  });
  expect(field(dialog(), '船号')).toHaveValue('HS-CONFLICT');
  expect(field(dialog(), '厂家')).toHaveValue('冲突厂');
  expect(screen.queryByText('船号绑定已创建')).toBeNull();
});

test('提交期间禁用重复提交、取消与关闭，完成后关窗', async () => {
  let resolvePost;
  api.post.mockImplementation(() => new Promise((resolve) => {
    resolvePost = resolve;
  }));
  await renderPage();

  fireEvent.click(
    within(sectionByTitle('全局船号 / 工程号 / 制作图绑定'))
      .getByRole('button', { name: '新增绑定' }),
  );
  fireEvent.change(field(dialog(), '船号'), { target: { value: 'HS-SAVING' } });
  fireEvent.click(within(dialog()).getByRole('button', { name: '新增绑定' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));

  const save = within(dialog()).getByRole('button', { name: '新增绑定' });
  const cancel = within(dialog()).getByRole('button', { name: '取消' });
  const close = within(dialog()).getByRole('button', { name: '关闭 新增绑定' });
  expect(save).toBeDisabled();
  expect(cancel).toBeDisabled();
  expect(close).toBeDisabled();

  fireEvent.click(save);
  fireEvent.click(close);
  fireEvent.click(document.querySelector('.modal-overlay'));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('dialog')).toBeInTheDocument();

  resolvePost(await okJson({}));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.post).toHaveBeenCalledTimes(1);
});

test('定置浮窗支持新增、编辑回填和启停', async () => {
  await renderPage();
  const mappingSection = sectionByTitle('区域 / 船号定置');

  fireEvent.click(within(mappingSection).getByRole('button', { name: '新增定置' }));
  let modal = dialog();
  expect(within(modal).getByRole('heading', { name: '新增定置' })).toBeInTheDocument();
  expect(within(modal).getByRole('option', { name: 'A 区 / A1' })).toBeInTheDocument();
  expect(within(modal).getByRole('option', { name: 'A 区 / A2' })).toBeInTheDocument();
  expect(field(modal, '作为主区域')).toBeChecked();
  fireEvent.change(field(modal, '库位'), { target: { value: '2' } });
  fireEvent.change(field(modal, '船号'), { target: { value: 'HS-NEW' } });
  fireEvent.click(field(modal, '作为主区域'));
  fireEvent.click(within(modal).getByRole('button', { name: '新增定置' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.post).toHaveBeenCalledWith('/shipyard/zone-mappings', {
    bin_id: 2,
    ship_no: 'HS-NEW',
    is_primary: false,
    warehouse_id: 1,
  });
  expect(screen.getByText('区域定置已创建')).toBeInTheDocument();

  const row = screen.getByText('A 区 / A1').closest('tr');
  fireEvent.click(within(row).getByRole('button', { name: '编辑' }));
  modal = dialog();
  expect(within(modal).getByRole('heading', { name: '编辑定置' })).toBeInTheDocument();
  expect(field(modal, '库位')).toHaveValue('1');
  expect(field(modal, '船号')).toHaveValue('HS-1');
  expect(field(modal, '作为主区域')).toBeChecked();
  fireEvent.click(within(modal).getByRole('button', { name: '保存修改' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.put).toHaveBeenCalledWith('/shipyard/zone-mappings/21', {
    bin_id: 1,
    ship_no: 'HS-1',
    is_primary: true,
    effective_from: '2026-12-20T09:30:00.000Z',
  });
  expect(screen.getByText('区域定置已更新')).toBeInTheDocument();

  fireEvent.click(within(row).getByRole('button', { name: '停用' }));
  await waitFor(() => {
    expect(api.put).toHaveBeenCalledWith('/shipyard/zone-mappings/21', {
      status: 'INACTIVE',
    });
  });
  expect(screen.getByText('区域定置已停用')).toBeInTheDocument();
});

test('空态引导点击新增，保留全局绑定说明', async () => {
  bindingRows = [];
  mappingRows = [];
  render(<ShipyardSettings />);

  expect(
    await screen.findByText('还没有船号绑定 → 点击「新增绑定」新增。'),
  ).toBeInTheDocument();
  expect(
    screen.getByText('还没有区域定置 → 点击「新增定置」新增。'),
  ).toBeInTheDocument();
  const bindingSection = sectionByTitle('全局船号 / 工程号 / 制作图绑定');
  expect(within(bindingSection).getByText(/所有仓库共享这组船号主数据/)).toBeInTheDocument();
  expect(within(bindingSection).queryByText(/上方表单/)).toBeNull();
  fireEvent.click(within(bindingSection).getByRole('button', { name: '新增绑定' }));
  expect(within(dialog()).getByRole('heading', { name: '新增绑定' })).toBeInTheDocument();
});

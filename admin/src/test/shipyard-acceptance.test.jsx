import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    postForm: vi.fn(),
    patch: vi.fn(),
  },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

const authState = vi.hoisted(() => ({ role: 'SHIPYARD_MANAGER' }));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { role: authState.role } }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardAcceptance from '../pages/ShipyardAcceptance.jsx';

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(error, status, message) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve({ error, message }),
  });
}

const manifestList = [
  {
    manifest_id: 'm-1',
    manifest_no: 'IN-001',
    status: 'CONFIRMED',
    expected_arrival_date: '2026-12-20',
    source_file_name: 'manifest.xlsx',
    created_at: '2026-12-08T09:00:00',
  },
];

const sheetOk = {
  sheet_id: 's-1',
  warehouse_id: 1,
  manifest_id: 'm-1',
  delivery_note_no: 'DN-001',
  supplier: '江南供应商',
  delivered_by: '李四',
  project_no: 'P-1',
  buyer: '王五',
  po_no: 'PO-1',
  urgent: false,
  ocr_status: 'OK',
  file_name: 'sheet.png',
  content_type: 'image/png',
  file_size: 2048,
  file_sha256: 'abc',
  uploaded_by: '张三',
  created_at: '2026-12-09T10:00:00',
  item_count: 2,
};

const sheetFailed = {
  ...sheetOk,
  sheet_id: 's-2',
  delivery_note_no: 'DN-002',
  ocr_status: 'FAILED',
  item_count: 3,
};

const detailSheet = {
  ...sheetOk,
  parsed: {
    fields: {
      acceptance_no: 'AC-001',
      delivery_note_no: 'DN-001',
      supplier: '江南供应商',
      delivered_by: '李四',
      urgent: true,
    },
    items: [
      {
        material_code: 'M-1',
        item_name: '钢板',
        item_spec: '10mm',
        unit: '张',
        supplied_quantity: '10',
        ordered_quantity: '10',
        qualified_quantity: '9',
        unqualified_quantity: '1',
        unqualified_reason: '边角变形',
        storage_location: 'A-01',
      },
    ],
    warnings: ['第 2 行数量缺失。'],
  },
};

const uploadResponse = {
  sheet: { ...detailSheet, sheet_id: 's-new' },
  matched_manifest: { manifest_id: 'm-1', manifest_no: 'IN-001' },
  warnings: ['已自动匹配到货清单。'],
};

// B21 differences contract: quantities are 3-decimal strings and must be
// rendered verbatim, so these fixtures deliberately avoid round numbers.
const differencesResponse = {
  matched_manifest: { manifest_id: 'm-1', manifest_no: 'IN-001' },
  comparisons: [
    {
      key: 'M-1|10mm',
      material_code: 'M-1',
      item_name: '钢板',
      item_spec: '10mm',
      manifest_quantity: '20.000',
      sheet_quantity: '18.000',
      difference: '-2.000',
      type: 'QUANTITY_MISMATCH',
    },
    {
      key: 'M-2|8mm',
      material_code: 'M-2',
      item_name: '角钢',
      item_spec: '8mm',
      manifest_quantity: '1000.000',
      sheet_quantity: '0.000',
      difference: '-1000.000',
      type: 'MISSING_IN_SHEET',
    },
    {
      key: 'M-9|5mm',
      material_code: 'M-9',
      item_name: '垫片',
      item_spec: '5mm',
      manifest_quantity: '0.000',
      sheet_quantity: '4.000',
      difference: '4.000',
      type: 'EXTRA_IN_SHEET',
    },
  ],
  totals: {
    manifest_quantity: '1020.000',
    sheet_quantity: '22.000',
    difference: '-998.000',
    mismatch_count: 3,
  },
  warnings: ['第 2 行数量缺失，已用合格数量代替供货量。'],
};

function mockApi({
  sheets = [sheetOk],
  total = 1,
  detail = detailSheet,
  differences = differencesResponse,
  differencesError = null,
} = {}) {
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/inbound/manifests?')) {
      return okJson({ manifests: manifestList });
    }
    if (path.startsWith('/shipyard/inbound/acceptance-sheets?')) {
      return okJson({ sheets, total, limit: 50, offset: 0 });
    }
    if (String(path).endsWith('/differences')) {
      return differencesError
        ? errorJson(differencesError.error, differencesError.status, differencesError.message)
        : okJson(differences);
    }
    if (path.startsWith('/shipyard/inbound/acceptance-sheets/')) {
      return okJson({ sheet: detail });
    }
    return okJson({});
  });
}

function pickFile(name = 'sheet.png', type = 'image/png') {
  const file = new File(['image-bytes'], name, { type });
  fireEvent.change(screen.getByLabelText('验收单图片'), {
    target: { files: [file] },
  });
  return file;
}

async function renderLoaded() {
  render(<ShipyardAcceptance />);
  await screen.findByText('DN-001');
}

async function openDetail() {
  await renderLoaded();
  fireEvent.click(screen.getByText('DN-001'));
  await screen.findByText('验收单 DN-001');
  await screen.findByText('AC-001');
}

function sheetWith(parsed) {
  return { ...detailSheet, parsed: { ...detailSheet.parsed, ...parsed } };
}

describe('ShipyardAcceptance', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    warehouseState.warehouseId = 1;
    authState.role = 'SHIPYARD_MANAGER';
    await i18n.changeLanguage('zh-CN');
  });

  it('上传带 warehouse_id、file 与指定 manifest_id，并展示 warnings、匹配入库清单与 OCR 状态', async () => {
    mockApi();
    api.postForm.mockResolvedValue(okJson(uploadResponse, 201));

    await renderLoaded();
    await screen.findByRole('option', { name: 'IN-001' });
    const file = pickFile();
    fireEvent.change(screen.getByLabelText('指定入库清单（可选）'), {
      target: { value: 'm-1' },
    });
    fireEvent.click(screen.getByRole('button', { name: '上传验收单' }));

    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(1));
    const [path, form] = api.postForm.mock.calls[0];
    expect(path).toBe('/shipyard/inbound/acceptance-sheets');
    expect(form.get('warehouse_id')).toBe('1');
    expect(form.get('file')).toBeInstanceOf(File);
    expect(form.get('file').name).toBe(file.name);
    expect(form.get('manifest_id')).toBe('m-1');

    const resultHeading = await screen.findByRole('heading', { name: '上传结果' });
    const resultSection = resultHeading.closest('section');
    expect(within(resultSection).getByText('已自动匹配到货清单。')).toBeInTheDocument();
    expect(within(resultSection).getByText('IN-001')).toBeInTheDocument();
    expect(within(resultSection).getByText('识别成功')).toBeInTheDocument();
  });

  it('未选择清单时 FormData 不含 manifest_id', async () => {
    mockApi();
    api.postForm.mockResolvedValue(okJson(uploadResponse, 201));

    await renderLoaded();
    pickFile();
    fireEvent.click(screen.getByRole('button', { name: '上传验收单' }));

    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(1));
    const [, form] = api.postForm.mock.calls[0];
    expect(form.has('manifest_id')).toBe(false);
  });

  it('列表渲染送货单号、OCR 状态与明细数', async () => {
    mockApi({ sheets: [sheetOk, sheetFailed], total: 2 });
    await renderLoaded();

    const okRow = screen.getByText('DN-001').closest('tr');
    expect(within(okRow).getByText('识别成功')).toBeInTheDocument();
    expect(within(okRow).getByText('2')).toBeInTheDocument();
    expect(within(okRow).getByText('张三')).toBeInTheDocument();

    const failedRow = screen.getByText('DN-002').closest('tr');
    expect(within(failedRow).getByText('识别失败')).toBeInTheDocument();
    expect(within(failedRow).getByText('3')).toBeInTheDocument();
  });

  it('列表按服务端分页，第二页请求 offset=50 并渲染对应行', async () => {
    const secondPageSheet = {
      ...sheetOk,
      sheet_id: 's-101',
      delivery_note_no: 'DN-101',
    };
    api.get.mockImplementation((path) => {
      if (path.startsWith('/shipyard/inbound/manifests?')) {
        return okJson({ manifests: manifestList });
      }
      if (path.startsWith('/shipyard/inbound/acceptance-sheets?')) {
        if (path.includes('offset=50')) {
          return okJson({
            sheets: [secondPageSheet],
            total: 120,
            limit: 50,
            offset: 50,
          });
        }
        return okJson({ sheets: [sheetOk], total: 120, limit: 50, offset: 0 });
      }
      return okJson({});
    });

    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));

    expect(await screen.findByText('DN-101')).toBeInTheDocument();
    const listCalls = api.get.mock.calls
      .map((call) => String(call[0]))
      .filter((path) => path.startsWith('/shipyard/inbound/acceptance-sheets?'));
    const latest = listCalls[listCalls.length - 1];
    expect(latest).toContain('limit=50');
    expect(latest).toContain('offset=50');
  });

  it('点击行打开详情，原图 src 含 sheet_id 与 /file，并渲染字段与明细', async () => {
    mockApi();
    await renderLoaded();

    fireEvent.click(screen.getByText('DN-001'));

    expect(await screen.findByText('验收单 DN-001')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/shipyard/inbound/acceptance-sheets/s-1');

    const image = screen.getByRole('img', { name: '原图' });
    expect(image.getAttribute('src')).toContain('s-1');
    expect(image.getAttribute('src')).toContain('/file');

    expect(screen.getByText('AC-001')).toBeInTheDocument();
    expect(screen.getByText('是')).toBeInTheDocument();
    expect(screen.getByText('M-1')).toBeInTheDocument();
    expect(screen.getByText('钢板')).toBeInTheDocument();
  });

  it('OCR 失败时显示识别失败徽标并原样展示 warnings', async () => {
    mockApi();
    api.postForm.mockResolvedValue(okJson({
      sheet: { ...detailSheet, sheet_id: 's-failed', ocr_status: 'FAILED' },
      matched_manifest: null,
      warnings: ['OCR 未识别，请人工核对。'],
    }, 201));

    await renderLoaded();
    pickFile();
    fireEvent.click(screen.getByRole('button', { name: '上传验收单' }));

    expect(await screen.findByText('OCR 未识别，请人工核对。')).toBeInTheDocument();
    expect(screen.getAllByText('识别失败').length).toBeGreaterThan(0);
    expect(screen.getAllByText('未匹配').length).toBeGreaterThan(0);
  });

  it('409 duplicate_acceptance_sheet 显示本地中文且不回显后端 message', async () => {
    mockApi();
    api.postForm.mockResolvedValue(errorJson(
      'duplicate_acceptance_sheet',
      409,
      'RAW BACKEND MESSAGE',
    ));

    await renderLoaded();
    pickFile();
    fireEvent.click(screen.getByRole('button', { name: '上传验收单' }));

    expect(await screen.findByText('该验收单已上传过 → 在列表中找到它，请勿重复上传。')).toBeInTheDocument();
    expect(screen.queryByText(/RAW BACKEND MESSAGE/)).toBeNull();
    expect(screen.queryByText(/duplicate_acceptance_sheet/)).toBeNull();
  });

  it('只读角色不渲染上传区，但列表仍可用', async () => {
    authState.role = 'RECEIVER';
    mockApi();
    await renderLoaded();

    expect(screen.queryByRole('button', { name: '上传验收单' })).toBeNull();
    expect(screen.queryByLabelText('验收单图片')).toBeNull();
    expect(screen.getByText('DN-001')).toBeInTheDocument();
  });

  it('未选择仓库时只提示选择仓库，不发起任何请求', async () => {
    warehouseState.warehouseId = null;
    mockApi();
    render(<ShipyardAcceptance />);

    expect(await screen.findByText('请先在顶部选择仓库')).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('写权限角色在详情显示修正按钮', async () => {
    mockApi();
    await openDetail();

    expect(screen.getByRole('button', { name: '修正' })).toBeInTheDocument();
  });

  it('只读角色在详情不显示修正按钮', async () => {
    authState.role = 'RECEIVER';
    mockApi();
    await openDetail();

    expect(screen.queryByRole('button', { name: '修正' })).toBeNull();
  });

  it('修改单个字段后 PATCH 只带该字段，成功后更新详情并退出编辑态', async () => {
    mockApi();
    api.patch.mockResolvedValue(okJson({
      sheet: sheetWith({
        fields: { ...detailSheet.parsed.fields, supplier: '新供应商' },
      }),
    }));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch.mock.calls[0][0])
      .toBe('/shipyard/inbound/acceptance-sheets/s-1');
    expect(api.patch.mock.calls[0][1]).toEqual({
      fields: { supplier: '新供应商' },
    });

    expect(await screen.findByText('修正已保存。')).toBeInTheDocument();
    expect(screen.getByText('新供应商')).toBeInTheDocument();
    expect(screen.queryByLabelText('供应商')).toBeNull();
    expect(screen.getByRole('button', { name: '修正' })).toBeInTheDocument();
  });

  it('修改明细数量后 PATCH 带完整 items，数量为 number', async () => {
    mockApi();
    api.patch.mockResolvedValue(okJson({
      sheet: sheetWith({
        items: [{ ...detailSheet.parsed.items[0], supplied_quantity: 12 }],
      }),
    }));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供货数量 1'), {
      target: { value: '12' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    const body = api.patch.mock.calls[0][1];
    expect(body.fields).toBeUndefined();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toEqual({
      material_code: 'M-1',
      item_name: '钢板',
      item_spec: '10mm',
      unit: '张',
      supplied_quantity: 12,
      ordered_quantity: 10,
      qualified_quantity: 9,
      unqualified_quantity: 1,
      unqualified_reason: '边角变形',
      storage_location: 'A-01',
    });
  });

  it('未修改直接保存不发请求并提示没有修改', async () => {
    mockApi();

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('没有修改 → 先改一处内容再保存。')).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('422 显示中文错误、保持编辑态并保留输入，不回显后端 message', async () => {
    mockApi();
    api.patch.mockResolvedValue(errorJson(
      'invalid_payload',
      422,
      'RAW BACKEND MESSAGE',
    ));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('修正内容不合法 → 检查必填数量后重试。')).toBeInTheDocument();
    expect(screen.queryByText(/RAW BACKEND MESSAGE/)).toBeNull();
    expect(screen.getByLabelText('供应商')).toHaveValue('新供应商');
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
  });

  it('取消编辑不发请求并恢复原详情', async () => {
    mockApi();

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '临时值' },
    });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('供应商')).toBeNull();
    expect(screen.queryByText('临时值')).toBeNull();
    const modal = screen.getByText('验收单 DN-001').closest('.modal');
    expect(within(modal).getByText('江南供应商')).toBeInTheDocument();
  });

  it('填写修正说明后 PATCH 带上 revision_note', async () => {
    mockApi();
    api.patch.mockResolvedValue(okJson({
      sheet: sheetWith({
        fields: { ...detailSheet.parsed.fields, supplier: '新供应商' },
      }),
    }));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.change(screen.getByLabelText('修正说明（可选）'), {
      target: { value: '人工修正 OCR 误识别' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch.mock.calls[0][1]).toEqual({
      fields: { supplier: '新供应商' },
      revision_note: '人工修正 OCR 误识别',
    });
  });

  it('修正说明超过 500 码点时阻止提交并提示中文错误', async () => {
    mockApi();

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.change(screen.getByLabelText('修正说明（可选）'), {
      target: { value: '字'.repeat(501) },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('修正说明不能超过 500 个字符 → 删减后重新保存。')).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.getByLabelText('供应商')).toHaveValue('新供应商');
  });

  it('关闭并从同一张单重新打开后，迟到的保存响应不覆盖新会话', async () => {
    mockApi();
    let resolvePatch;
    api.patch.mockReturnValue(new Promise((resolve) => {
      resolvePatch = resolve;
    }));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '旧会话值' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));

    fireEvent.click(document.querySelector('.modal-close'));
    expect(screen.queryByText('验收单 DN-001')).toBeNull();

    fireEvent.click(screen.getByText('DN-001'));
    await screen.findByText('验收单 DN-001');
    await screen.findByText('AC-001');
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新会话值' },
    });

    await act(async () => {
      resolvePatch({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          sheet: sheetWith({
            fields: { ...detailSheet.parsed.fields, supplier: '旧会话值' },
          }),
        }),
      });
      await Promise.resolve();
    });

    expect(screen.getByLabelText('供应商')).toHaveValue('新会话值');
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
    expect(screen.queryByText('修正已保存。')).toBeNull();
    expect(screen.queryByText('旧会话值')).toBeNull();
  });

  it('404 显示中文提示并保持编辑态', async () => {
    mockApi();
    api.patch.mockResolvedValue(errorJson(
      'acceptance_sheet_not_found',
      404,
      'RAW BACKEND MESSAGE',
    ));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('验收单不存在或已被删除 → 刷新列表后重试。')).toBeInTheDocument();
    expect(screen.queryByText(/RAW BACKEND MESSAGE/)).toBeNull();
    expect(screen.getByLabelText('供应商')).toHaveValue('新供应商');
  });

  it('403 显示中文提示并保持编辑态', async () => {
    mockApi();
    api.patch.mockResolvedValue(errorJson(
      'role_forbidden',
      403,
      'RAW BACKEND MESSAGE',
    ));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('当前账号没有到货验收单权限 → 联系船厂主管开通权限。')).toBeInTheDocument();
    expect(screen.queryByText(/RAW BACKEND MESSAGE/)).toBeNull();
    expect(screen.getByLabelText('供应商')).toHaveValue('新供应商');
  });

  it('点击对比入库清单请求差异端点并渲染 totals、三类差异行与中文徽标', async () => {
    mockApi();
    await openDetail();

    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/shipyard/inbound/acceptance-sheets/s-1/differences',
    ));

    const diff = await screen.findByRole('region', { name: '与入库清单差异' });
    const totals = within(diff).getByTestId('acceptance-diff-totals');
    expect(within(totals).getByText('入库清单数量')).toBeInTheDocument();
    expect(within(totals).getByText('1020.000')).toBeInTheDocument();
    expect(within(totals).getByText('验收数量')).toBeInTheDocument();
    expect(within(totals).getByText('22.000')).toBeInTheDocument();
    expect(within(totals).getByText('差额')).toBeInTheDocument();
    expect(within(totals).getByText('-998.000')).toBeInTheDocument();
    expect(within(totals).getByText('差异行数')).toBeInTheDocument();
    expect(within(totals).getByText('3')).toBeInTheDocument();

    expect(within(diff).getByText('数量不符')).toBeInTheDocument();
    expect(within(diff).getByText('入库清单有、验收单无')).toBeInTheDocument();
    expect(within(diff).getByText('验收单多出')).toBeInTheDocument();
    expect(within(diff).getByText('IN-001')).toBeInTheDocument();
    expect(within(diff).getByText('第 2 行数量缺失，已用合格数量代替供货量。'))
      .toBeInTheDocument();
  });

  it('差异数量按契约字符串原样渲染，不做数字格式化', async () => {
    mockApi();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));

    const diff = await screen.findByRole('region', { name: '与入库清单差异' });
    expect(within(diff).getByText('-2.000')).toBeInTheDocument();
    expect(within(diff).getByText('1000.000')).toBeInTheDocument();
    expect(within(diff).getByText('-1000.000')).toBeInTheDocument();
    expect(within(diff).getByText('20.000')).toBeInTheDocument();
    expect(within(diff).getByText('18.000')).toBeInTheDocument();
    expect(within(diff).getAllByText('0.000')).toHaveLength(2);
    // No thousands separator / rounding may be introduced by the renderer.
    expect(within(diff).queryByText('1,000.000')).toBeNull();
    expect(within(diff).queryByText('1,020.000')).toBeNull();
    expect(within(diff).queryByText('1020')).toBeNull();
    expect(within(diff).queryByText('-998')).toBeNull();
  });

  it('未匹配入库清单时展示空态与 warnings 原文，不渲染清单号', async () => {
    mockApi({
      differences: {
        matched_manifest: null,
        comparisons: [],
        totals: {
          manifest_quantity: '0.000',
          sheet_quantity: '0.000',
          difference: '0.000',
          mismatch_count: 0,
        },
        warnings: ['清单未匹配，仅按验收单数量统计。'],
      },
    });
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));

    const diff = await screen.findByRole('region', { name: '与入库清单差异' });
    const totals = within(diff).getByTestId('acceptance-diff-totals');
    // A zero must still render: displayValue must not turn 0 into an em dash.
    expect(within(totals).getAllByText('0.000')).toHaveLength(3);
    expect(within(totals).getByText('0')).toBeInTheDocument();
    expect(within(diff).getByText('未匹配入库清单')).toBeInTheDocument();
    expect(within(diff).getByText('清单未匹配，仅按验收单数量统计。')).toBeInTheDocument();
    expect(within(diff).getByText('无差异')).toBeInTheDocument();
    expect(within(diff).queryByText('IN-001')).toBeNull();
  });

  it('差异请求失败时显示中文错误且详情仍可用', async () => {
    mockApi({
      differencesError: {
        error: 'internal_error',
        status: 500,
        message: 'RAW BACKEND MESSAGE',
      },
    });
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));

    expect(await screen.findByText('操作失败 → 稍后重试，仍失败请刷新页面。')).toBeInTheDocument();
    expect(screen.queryByText(/RAW BACKEND MESSAGE/)).toBeNull();
    expect(screen.getByText('AC-001')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '修正' })).toBeInTheDocument();
  });

  it('差异端点对 sheet_id 做 encodeURIComponent', async () => {
    mockApi({ detail: { ...detailSheet, sheet_id: 's/1' } });
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));

    await waitFor(() => expect(api.get).toHaveBeenCalledWith(
      '/shipyard/inbound/acceptance-sheets/s%2F1/differences',
    ));
    expect(await screen.findByRole('region', { name: '与入库清单差异' })).toBeInTheDocument();
  });

  it('修正保存成功后差异被重新拉取', async () => {
    mockApi();
    api.patch.mockResolvedValue(okJson({
      sheet: sheetWith({
        fields: { ...detailSheet.parsed.fields, supplier: '新供应商' },
      }),
    }));

    const diffCalls = () => api.get.mock.calls
      .map((call) => String(call[0]))
      .filter((path) => path.endsWith('/differences'));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));
    await screen.findByRole('region', { name: '与入库清单差异' });
    await waitFor(() => expect(diffCalls()).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(diffCalls()).toHaveLength(2));
    expect(diffCalls()).toEqual([
      '/shipyard/inbound/acceptance-sheets/s-1/differences',
      '/shipyard/inbound/acceptance-sheets/s-1/differences',
    ]);
    expect(await screen.findByText('修正已保存。')).toBeInTheDocument();
  });

  it('差异视图未打开时保存成功不请求差异端点', async () => {
    mockApi();
    api.patch.mockResolvedValue(okJson({
      sheet: sheetWith({
        fields: { ...detailSheet.parsed.fields, supplier: '新供应商' },
      }),
    }));

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '修正' }));
    fireEvent.change(screen.getByLabelText('供应商'), {
      target: { value: '新供应商' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(await screen.findByText('修正已保存。')).toBeInTheDocument();
    const diffCalls = api.get.mock.calls
      .map((call) => String(call[0]))
      .filter((path) => path.endsWith('/differences'));
    expect(diffCalls).toEqual([]);
  });

  it('关闭弹窗后迟到的差异响应不会串到下一次打开', async () => {
    mockApi();
    const baseImplementation = api.get.getMockImplementation();
    const secondResponse = {
      ...differencesResponse,
      matched_manifest: { manifest_id: 'm-2', manifest_no: 'IN-002' },
      totals: {
        manifest_quantity: '500.000',
        sheet_quantity: '99.000',
        difference: '-401.000',
        mismatch_count: 3,
      },
    };
    let resolveFirst;
    let diffCalls = 0;
    api.get.mockImplementation((path) => {
      if (String(path).endsWith('/differences')) {
        diffCalls += 1;
        if (diffCalls === 1) {
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        }
        return okJson(secondResponse);
      }
      return baseImplementation(path);
    });

    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));
    await waitFor(() => expect(resolveFirst).toBeTypeOf('function'));

    // Close and reopen the same sheet, then ask for the diff again: only the
    // second request belongs to the reopened modal.
    fireEvent.click(document.querySelector('.modal-close'));
    expect(screen.queryByText('验收单 DN-001')).toBeNull();
    fireEvent.click(screen.getByText('DN-001'));
    await screen.findByText('验收单 DN-001');
    await screen.findByText('AC-001');
    fireEvent.click(screen.getByRole('button', { name: '对比入库清单' }));

    const diff = await screen.findByRole('region', { name: '与入库清单差异' });
    expect(within(diff).getByText('IN-002')).toBeInTheDocument();
    expect(within(diff).getByText('99.000')).toBeInTheDocument();
    // The second response settled, so the entry button is usable again.
    expect(screen.getByRole('button', { name: '对比入库清单' })).toBeEnabled();

    // The first (stale) load from the previous modal resolves late.
    await act(async () => {
      resolveFirst(await okJson(differencesResponse));
      await Promise.resolve();
    });

    expect(within(diff).getByText('IN-002')).toBeInTheDocument();
    expect(within(diff).getByText('99.000')).toBeInTheDocument();
    expect(within(diff).queryByText('IN-001')).toBeNull();
    expect(within(diff).queryByText('1020.000')).toBeNull();
    expect(screen.getByRole('button', { name: '对比入库清单' })).toBeEnabled();
  });
});

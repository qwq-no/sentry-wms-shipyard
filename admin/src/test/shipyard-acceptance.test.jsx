import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

function mockApi({ sheets = [sheetOk], total = 1, detail = detailSheet } = {}) {
  api.get.mockImplementation((path) => {
    if (path.startsWith('/shipyard/inbound/manifests?')) {
      return okJson({ manifests: manifestList });
    }
    if (path.startsWith('/shipyard/inbound/acceptance-sheets?')) {
      return okJson({ sheets, total, limit: 50, offset: 0 });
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

describe('ShipyardAcceptance', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    warehouseState.warehouseId = 1;
    authState.role = 'SHIPYARD_MANAGER';
    await i18n.changeLanguage('zh-CN');
  });

  it('上传带 warehouse_id、file 与指定 manifest_id，并展示 warnings、匹配清单与 OCR 状态', async () => {
    mockApi();
    api.postForm.mockResolvedValue(okJson(uploadResponse, 201));

    await renderLoaded();
    await screen.findByRole('option', { name: 'IN-001' });
    const file = pickFile();
    fireEvent.change(screen.getByLabelText('指定清单（可选）'), {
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

    expect(await screen.findByText('该验收单已上传过，请勿重复上传。')).toBeInTheDocument();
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
});

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    postForm: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

const warehouseState = vi.hoisted(() => ({
  warehouseId: 1,
  warehouses: [],
  warehouse: null,
}));
vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => warehouseState,
}));

const authState = vi.hoisted(() => ({
  user: { role: 'ADMIN', allowed_pages: ['inbound', 'shipyard-outbound'] },
}));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import PrewarehouseInboundImportsSection from '../components/PrewarehouseInboundImportsSection.jsx';
import ShipyardPrewarehouse from '../pages/ShipyardPrewarehouse.jsx';

const IMPORTS_PATH = '/shipyard/prewarehouse/imports';
const ADMIN_USER = { role: 'ADMIN', allowed_pages: ['inbound', 'shipyard-outbound'] };
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

let server;
let clickedLinks;
let createdBlobs;
let anchorClickSpy;

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(status, data = { error: 'server-secret-text', message: 'server-secret-text' }) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve(data),
  });
}

function okBlob(blob, headers = {}) {
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: {
      get: (name) => {
        const lowered = String(name).toLowerCase();
        const key = Object.keys(headers).find((item) => item.toLowerCase() === lowered);
        return key === undefined ? null : headers[key];
      },
    },
    blob: () => Promise.resolve(blob),
  });
}

function urlOf(path) {
  const [pathname, rawQuery = ''] = String(path).split('?');
  return { pathname, query: new URLSearchParams(rawQuery) };
}

function pageResponse(items, total, query) {
  const limit = Number(query.get('limit') || 50);
  const offset = Number(query.get('offset') || 0);
  return okJson({
    warehouse_id: Number(query.get('warehouse_id') || 1),
    items: items.slice(offset, offset + limit),
    total: total === undefined || total === null ? items.length : total,
    limit,
    offset,
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readBlobText(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

function csvRows(text) {
  return text.replace(/\r\n$/, '').split('\r\n');
}

function makeImport(index = 0, overrides = {}) {
  return {
    import_id: `imp-${index}`,
    warehouse_id: 1,
    source_file_name: `delivery-${index}.xlsx`,
    source_file_size: 2048,
    source_sheet_name: '交货明细',
    header_row_no: 2,
    accepted_row_count: 10 + index,
    pallet_group_count: 2,
    item_count: 5,
    skipped_no_pallet_count: 1,
    pool_count: 1,
    pool_line_count: 3,
    imported_by: 'manager1',
    imported_at: '2026-12-28T10:00:00',
    ...overrides,
  };
}

function installServer({
  listItems = [],
  listTotal,
  exportItems,
  exportTotal,
  listHandler,
  exportHandler,
  fileHandler,
}) {
  server.handler = (path, options) => {
    const { pathname, query } = urlOf(path);
    if (pathname === IMPORTS_PATH) {
      if (query.get('limit') === '200') {
        if (exportHandler) return exportHandler(path, options, query);
        const rows = exportItems === undefined ? listItems : exportItems;
        return pageResponse(rows, exportTotal, query);
      }
      if (listHandler) return listHandler(path, options, query);
      return pageResponse(listItems, listTotal, query);
    }
    if (/^\/shipyard\/prewarehouse\/imports\/.+\/file$/.test(pathname)) {
      if (fileHandler) return fileHandler(path, options, pathname);
      return okBlob(new Blob(['xlsx-bytes']), {});
    }
    return okJson({ pallet_groups: [], items: [], total: 0, limit: 50, offset: 0 });
  };
}

function importListCalls() {
  return api.get.mock.calls
    .filter(([path]) => {
      const { pathname, query } = urlOf(path);
      return pathname === IMPORTS_PATH && query.get('limit') !== '200';
    })
    .map(([path, options]) => ({ url: urlOf(path), options }));
}

function exportCalls() {
  return api.get.mock.calls
    .filter(([path]) => {
      const { pathname, query } = urlOf(path);
      return pathname === IMPORTS_PATH && query.get('limit') === '200';
    })
    .map(([path, options]) => ({ url: urlOf(path), options }));
}

function fileCalls() {
  return api.get.mock.calls
    .filter(([path]) => /^\/shipyard\/prewarehouse\/imports\/.+\/file$/.test(urlOf(path).pathname))
    .map(([path, options]) => ({ url: urlOf(path), options }));
}

function renderSection({ canRead = true, warehouseId = 1 } = {}) {
  return render(
    <PrewarehouseInboundImportsSection warehouseId={warehouseId} canRead={canRead} />,
  );
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/shipyard-prewarehouse']}>
      <ShipyardPrewarehouse />
    </MemoryRouter>,
  );
}

function section() {
  return screen.getByTestId('prewarehouse-inbound-imports-section');
}

function csvHeader(t) {
  const p = 'shipyardPrewarehouse.inboundImports.columns';
  return [
    t(`${p}.fileName`),
    t(`${p}.sheetName`),
    t(`${p}.fileSize`),
    t(`${p}.acceptedRowCount`),
    t(`${p}.palletGroupCount`),
    t(`${p}.itemCount`),
    t(`${p}.skippedNoPalletCount`),
    t(`${p}.poolCount`),
    t(`${p}.poolLineCount`),
    t(`${p}.importedBy`),
    t(`${p}.importedAt`),
    t(`${p}.importId`),
  ].join(',');
}

function waitForDownloadCount(count) {
  return waitFor(() => expect(clickedLinks).toHaveLength(count));
}

function downloadButton(importId) {
  return screen.getByTestId(`prewarehouse-inbound-import-download-${importId}`);
}

async function downloadedCsv(index = -1) {
  const blob = createdBlobs.at(index);
  return readBlobText(blob);
}

beforeEach(async () => {
  server = { handler: null };
  clickedLinks = [];
  createdBlobs = [];
  api.get.mockReset();
  api.get.mockImplementation((path, options) => {
    if (server.handler) return server.handler(path, options);
    return okJson({});
  });
  authState.user = { ...ADMIN_USER };
  warehouseState.warehouseId = 1;
  URL.createObjectURL = vi.fn((blob) => {
    createdBlobs.push(blob);
    return `blob:mock-${createdBlobs.length}`;
  });
  URL.revokeObjectURL = vi.fn();
  anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(function recordClick() {
      clickedLinks.push(this);
    });
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  anchorClickSpy.mockRestore();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  await i18n.changeLanguage('zh-CN');
});

// ── List / search / paging ───────────────────────────────────────────────────

test('F218 入库导入记录首屏按当前仓请求、列与行展示完整、分页切页重新请求', async () => {
  const listItems = Array.from({ length: 120 }, (_, index) => makeImport(index, {
    source_file_name: index === 0 ? '首屏导入.xlsx' : `delivery-${index}.xlsx`,
    source_sheet_name: index === 0 ? '交货明细A' : '交货明细',
    source_file_size: index === 0 ? 2048 : 1024 * 1024 * 2,
    accepted_row_count: index === 0 ? 7 : 10,
    pallet_group_count: index === 0 ? 8 : 2,
    item_count: index === 0 ? 9 : 5,
    skipped_no_pallet_count: index === 0 ? 10 : 1,
    pool_count: index === 0 ? 11 : 1,
    pool_line_count: index === 0 ? 12 : 3,
    imported_by: index === 0 ? '张三' : 'manager1',
    header_row_no: 42,
  }));
  installServer({ listItems, listTotal: 120 });
  renderSection();
  await within(section()).findByText('首屏导入.xlsx');

  expect(importListCalls()).toHaveLength(1);
  const first = importListCalls()[0];
  expect(first.url.pathname).toBe(IMPORTS_PATH);
  expect(first.url.query.get('warehouse_id')).toBe('1');
  expect(first.url.query.get('limit')).toBe('50');
  expect(first.url.query.get('offset')).toBe('0');
  expect(first.url.query.has('q')).toBe(false);
  expect(first.options.cache).toBe('no-store');
  expect(first.options.signal).toBeInstanceOf(AbortSignal);

  expect(within(section()).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '文件名',
    '接收行数',
    '导入人',
    '导入时间',
    '操作',
  ]);
  const firstRow = within(section()).getByText('首屏导入.xlsx').closest('tr');
  const cells = within(firstRow).getAllByRole('cell').map((node) => node.textContent.trim());
  expect(cells.slice(0, 4)).toEqual([
    '首屏导入.xlsx',
    '7托盘组 8 · 物资 9',
    '张三',
    '2026-12-28 10:00',
  ]);
  expect(firstRow).toHaveTextContent('查看详情');
  expect(firstRow).toHaveTextContent('下载原件');
  fireEvent.click(within(firstRow).getByRole('button', { name: '查看详情' }));
  const detail = await within(section()).findByTestId('prewarehouse-inbound-import-detail');
  expect(detail).toHaveTextContent('交货明细A');
  expect(detail).toHaveTextContent('2.0 KB');
  expect(detail).toHaveTextContent('未录入托盘行数');
  expect(detail).toHaveTextContent('货池行数');
  fireEvent.click(within(section()).getByRole('button', { name: '关闭' }));
  // Not an internal bytes/sha/header-row display; no write actions exist.
  expect(section()).not.toHaveTextContent('header_row_no');
  expect(section()).not.toHaveTextContent('sha256');
  expect(within(section()).queryByRole('button', { name: /编辑|删除|重新导入/ })).toBeNull();

  expect(within(section()).getByText('第 1 / 3 页（共 120 条）')).toBeInTheDocument();
  fireEvent.click(within(section()).getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('offset')).toBe('50'));
  await within(section()).findByText('delivery-51.xlsx');
  expect(within(section()).getByText('第 2 / 3 页（共 120 条）')).toBeInTheDocument();
  expect(within(section()).queryByText('首屏导入.xlsx')).toBeNull();
});

test('F218 搜索草稿不发送，Enter/按钮应用已输入关键词并回到第一页；空白不发 q，清除恢复', async () => {
  const listItems = Array.from({ length: 60 }, (_, index) => makeImport(index, {
    source_file_name: index === 50 ? '第二页文件.xlsx' : `delivery-${index}.xlsx`,
  }));
  installServer({ listItems, listTotal: 60 });
  renderSection();
  await within(section()).findByText('delivery-0.xlsx');

  fireEvent.click(within(section()).getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('offset')).toBe('50'));
  const callsBeforeDraft = importListCalls().length;

  const input = within(section()).getByLabelText('搜索导入记录');
  fireEvent.change(input, { target: { value: '  报告  ' } });
  await act(async () => { await Promise.resolve(); });
  expect(importListCalls()).toHaveLength(callsBeforeDraft);
  expect(importListCalls().at(-1).url.query.has('q')).toBe(false);

  fireEvent.submit(input.closest('form'));
  await waitFor(() => {
    const last = importListCalls().at(-1).url.query;
    expect(last.get('q')).toBe('报告');
    expect(last.get('offset')).toBe('0');
  });
  expect(input).toHaveValue('报告');
  const callsAfterApply = importListCalls().length;

  // Whitespace-only search never sends a q parameter.
  fireEvent.change(input, { target: { value: '   ' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls().length).toBeGreaterThan(callsAfterApply));
  const blank = importListCalls().at(-1).url.query;
  expect(blank.has('q')).toBe(false);
  expect(blank.get('offset')).toBe('0');
  expect(input).toHaveValue('');
  const callsAfterBlank = importListCalls().length;

  // Applying a keyword then clearing removes q and returns to page 1.
  fireEvent.change(input, { target: { value: '第二页' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('q')).toBe('第二页'));
  fireEvent.click(within(section()).getByRole('button', { name: '清空搜索' }));
  await waitFor(() => expect(importListCalls().length).toBeGreaterThan(callsAfterBlank + 1));
  const cleared = importListCalls().at(-1).url.query;
  expect(cleared.has('q')).toBe(false);
  expect(cleared.get('offset')).toBe('0');
  expect(input).toHaveValue('');
});

test('F218 查询/翻页迟到响应被隔离：旧请求后返回不覆盖新结果', async () => {
  const oldPage = deferred();
  const listItems = [makeImport(0, { source_file_name: 'OLD-ROW.xlsx' })];
  installServer({
    listHandler: (path, options, query) => {
      if (query.get('q') === 'NEW') {
        return okJson({
          warehouse_id: 1,
          items: [makeImport(1, { source_file_name: 'NEW-ROW.xlsx' })],
          total: 1,
          limit: 50,
          offset: 0,
        });
      }
      return oldPage.promise;
    },
  });
  renderSection();
  await waitFor(() => expect(importListCalls()).toHaveLength(1));
  const input = within(section()).getByLabelText('搜索导入记录');
  fireEvent.change(input, { target: { value: 'NEW' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls()).toHaveLength(2));
  await within(section()).findByText('NEW-ROW.xlsx');

  await act(async () => {
    oldPage.resolve(okJson({
      warehouse_id: 1,
      items: listItems,
      total: 1,
      limit: 50,
      offset: 0,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(within(section()).getByText('NEW-ROW.xlsx')).toBeInTheDocument();
  expect(within(section()).queryByText('OLD-ROW.xlsx')).toBeNull();
});

test('F218 加载中/空态/筛选后空态文案与分页隐藏', async () => {
  const pending = deferred();
  installServer({ listHandler: () => pending.promise });
  renderSection();
  expect(await within(section()).findByText('正在加载入库导入记录…')).toBeInTheDocument();
  expect(within(section()).queryByText(/第 1 \/ 1 页/)).toBeNull();

  await act(async () => {
    pending.resolve(okJson({ warehouse_id: 1, items: [], total: 0, limit: 50, offset: 0 }));
    await Promise.resolve();
  });
  expect(await within(section()).findByText('当前仓库暂无入库导入记录。')).toBeInTheDocument();
  expect(within(section()).queryByRole('button', { name: '下一页' })).toBeNull();

  const input = within(section()).getByLabelText('搜索导入记录');
  fireEvent.change(input, { target: { value: '没有' } });
  fireEvent.submit(input.closest('form'));
  expect(await within(section()).findByText('当前关键词下没有匹配的入库导入记录。'))
    .toBeInTheDocument();
});

test('F218 列表失败（401/403/404/5xx/网络/非法响应）为本地文案、不自动重发，手动重试恢复', async () => {
  const cases = [
    () => errorJson(401),
    () => errorJson(403),
    () => errorJson(404),
    () => errorJson(500),
    () => Promise.reject(new TypeError('Failed to fetch')),
    () => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('bad json')),
    }),
    () => okJson({ items: 'not-array', total: 1 }),
  ];
  for (const failure of cases) {
    let failing = true;
    installServer({
      listHandler: () => {
        if (failing) return failure();
        return okJson({
          warehouse_id: 1,
          items: [makeImport(0, { source_file_name: '恢复成功.xlsx' })],
          total: 1,
          limit: 50,
          offset: 0,
        });
      },
    });
    const view = renderSection();
    const errorBox = await within(section()).findByTestId('prewarehouse-inbound-imports-load-error');
    expect(errorBox).toHaveTextContent('入库导入记录加载失败 → 请点击「重试加载导入记录」再试。');
    expect(errorBox).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(importListCalls()).toHaveLength(1);

    failing = false;
    fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-retry'));
    await within(section()).findByText('恢复成功.xlsx');
    expect(within(section()).queryByTestId('prewarehouse-inbound-imports-load-error')).toBeNull();
    expect(importListCalls()).toHaveLength(2);
    view.unmount();
    api.get.mockClear();
  }
});

test('F218 切仓/卸载取消旧列表请求，迟到响应不覆盖新仓列表', async () => {
  const oldWarehouse = deferred();
  installServer({
    listHandler: (path, options, query) => {
      if (query.get('warehouse_id') === '1') return oldWarehouse.promise;
      return okJson({
        warehouse_id: 2,
        items: [makeImport(2, { warehouse_id: 2, source_file_name: 'WH2-ROW.xlsx' })],
        total: 1,
        limit: 50,
        offset: 0,
      });
    },
  });
  const view = renderPage();
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('warehouse_id')).toBe('1'));
  warehouseState.warehouseId = 2;
  view.rerender(
    <MemoryRouter initialEntries={['/shipyard-prewarehouse']}>
      <ShipyardPrewarehouse />
    </MemoryRouter>,
  );
  await within(section()).findByText('WH2-ROW.xlsx');
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('warehouse_id')).toBe('2'));

  await act(async () => {
    oldWarehouse.resolve(okJson({
      warehouse_id: 1,
      items: [makeImport(1, { source_file_name: 'WH1-LATE.xlsx' })],
      total: 1,
      limit: 50,
      offset: 0,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(within(section()).getByText('WH2-ROW.xlsx')).toBeInTheDocument();
  expect(within(section()).queryByText('WH1-LATE.xlsx')).toBeNull();
  view.unmount();
});

test('F218 卸载取消旧列表请求，迟到响应不覆盖且不抛异常', async () => {
  const pending = deferred();
  installServer({ listHandler: () => pending.promise });
  const view = renderSection();
  await waitFor(() => expect(importListCalls()).toHaveLength(1));
  view.unmount();
  await act(async () => {
    pending.resolve(okJson({
      warehouse_id: 1,
      items: [makeImport(0, { source_file_name: 'LATE-AFTER-UNMOUNT.xlsx' })],
      total: 1,
      limit: 50,
      offset: 0,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(importListCalls()).toHaveLength(1);
});

// ── Original file download ──────────────────────────────────────────────────

test('F218 下载原件带鉴权取 /file，优先 filename* 安全文件名，防双击且不阻塞列表翻页', async () => {
  const pending = deferred();
  const listItems = Array.from({ length: 60 }, (_, index) => makeImport(index, {
    source_file_name: index === 0 ? '待下载.xlsx' : `delivery-${index}.xlsx`,
  }));
  installServer({
    listItems,
    listTotal: 60,
    fileHandler: (path) => {
      if (path.endsWith('/imp-0/file')) return pending.promise;
      return okBlob(new Blob(['SECRET-BLOB-CONTENT']), {});
    },
  });
  renderSection();
  await within(section()).findByText('待下载.xlsx');

  const button = downloadButton('imp-0');
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在下载…');
  expect(fileCalls()).toHaveLength(1);
  const fileCall = fileCalls()[0];
  expect(fileCall.url.pathname).toBe(`${IMPORTS_PATH}/imp-0/file`);
  expect(fileCall.options.signal).toBeInstanceOf(AbortSignal);
  expect(fileCall.options.cache).toBe('no-store');

  // The list stays usable while the file is downloading.
  fireEvent.click(within(section()).getByRole('button', { name: '下一页' }));
  await within(section()).findByText('delivery-51.xlsx');
  expect(importListCalls().at(-1).url.query.get('offset')).toBe('50');
  expect(createdBlobs).toHaveLength(0);

  await act(async () => {
    pending.resolve(okBlob(new Blob(['SECRET-BLOB-CONTENT']), {
      'Content-Disposition': `attachment; filename="fallback.xlsx"; filename*=UTF-8''${encodeURIComponent('入库原件.xlsx')}`,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  expect(clickedLinks[0].download).toBe('入库原件.xlsx');
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(createdBlobs[0]).toBeInstanceOf(Blob);
  expect(section()).not.toHaveTextContent('SECRET-BLOB-CONTENT');
});

test('F218 下载原件文件名安全清洗/回退 import-<id>.xlsx，非法或危险文件名不采用', async () => {
  const cases = [
    [{}, 'import-imp-0.xlsx'],
    [{ 'Content-Disposition': 'attachment; filename="plain.xlsx"' }, 'plain.xlsx'],
    [{ 'Content-Disposition': 'attachment; filename="../../evil.xlsx"' }, 'evil.xlsx'],
    [{ 'Content-Disposition': 'attachment; filename="C:\\\\temp\\\\报告.xlsx"' }, '报告.xlsx'],
    [{ 'Content-Disposition': 'attachment; filename="unsafe.exe"' }, 'import-imp-0.xlsx'],
    [{ 'Content-Disposition': 'attachment; filename=".."' }, 'import-imp-0.xlsx'],
    [{
      'Content-Disposition': `attachment; filename="fallback.xlsx"; filename*=UTF-8''${encodeURIComponent('../危险 名称.xlsx')}`,
    }, '危险 名称.xlsx'],
    [{
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('无扩展名')}`,
    }, 'import-imp-0.xlsx'],
  ];
  let attempt = 0;
  installServer({
    listItems: [makeImport(0, { source_file_name: '文件名.xlsx' })],
    fileHandler: () => {
      const headers = cases[attempt][0];
      attempt += 1;
      return okBlob(new Blob(['xlsx-bytes']), headers);
    },
  });
  renderSection();
  await within(section()).findByText('文件名.xlsx');
  for (const [index, [, expected]] of cases.entries()) {
    fireEvent.click(downloadButton('imp-0'));
    await waitFor(() => expect(clickedLinks).toHaveLength(index + 1));
    const link = clickedLinks.at(-1);
    expect(link.download).toBe(expected);
    expect(link.download).not.toContain('/');
    expect(link.download).not.toContain('\\');
    await waitFor(() => expect(downloadButton('imp-0')).toBeEnabled());
  }
  expect(clickedLinks).toHaveLength(cases.length);
});

test('F218 下载原件 401/403/5xx/418/网络为本地文案、不自动重发、不下载、不回显错误体', async () => {
  const cases = [
    [401, '登录状态已失效或当前账号无权下载 → 请重新登录后再试。'],
    [403, '当前账号无权下载该原件 → 请联系管理员。'],
    [500, '下载服务暂时不可用 → 请稍后手动重试。'],
    [503, '下载服务暂时不可用 → 请稍后手动重试。'],
    [418, '下载失败 → 请稍后手动重试。'],
  ];
  for (const [status, text] of cases) {
    installServer({
      listItems: [makeImport(0, { source_file_name: '下载失败.xlsx' })],
      fileHandler: () => errorJson(status),
    });
    const view = renderSection();
    await within(section()).findByText('下载失败.xlsx');
    fireEvent.click(downloadButton('imp-0'));
    const feedback = await within(section())
      .findByTestId('prewarehouse-inbound-imports-download-feedback');
    expect(feedback).toHaveTextContent(text);
    expect(feedback).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(fileCalls()).toHaveLength(1);
    expect(importListCalls()).toHaveLength(1);
    expect(clickedLinks).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    view.unmount();
    api.get.mockClear();
  }

  installServer({
    listItems: [makeImport(0, { source_file_name: '下载网络失败.xlsx' })],
    fileHandler: () => Promise.reject(new TypeError('Failed to fetch')),
  });
  const view = renderSection();
  await within(section()).findByText('下载网络失败.xlsx');
  fireEvent.click(downloadButton('imp-0'));
  await waitFor(() => expect(within(section())
    .getByTestId('prewarehouse-inbound-imports-download-feedback'))
    .toHaveTextContent('网络异常，原件未下载 → 请检查网络后稍后手动重试。'));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(fileCalls()).toHaveLength(1);
  expect(clickedLinks).toHaveLength(0);
  view.unmount();
});

test('F218 下载中原件被删除（404）：本地提示、刷新列表且不下载', async () => {
  let deleted = false;
  installServer({
    listHandler: () => {
      if (deleted) {
        return okJson({
          warehouse_id: 1,
          items: [makeImport(1, { source_file_name: '仍在.xlsx' })],
          total: 1,
          limit: 50,
          offset: 0,
        });
      }
      return okJson({
        warehouse_id: 1,
        items: [
          makeImport(0, { source_file_name: '马上删除.xlsx' }),
          makeImport(1, { source_file_name: '仍在.xlsx' }),
        ],
        total: 2,
        limit: 50,
        offset: 0,
      });
    },
    fileHandler: () => {
      deleted = true;
      return errorJson(404);
    },
  });
  renderSection();
  await within(section()).findByText('马上删除.xlsx');
  expect(importListCalls()).toHaveLength(1);

  fireEvent.click(downloadButton('imp-0'));
  await waitFor(() => expect(within(section())
    .getByTestId('prewarehouse-inbound-imports-download-feedback'))
    .toHaveTextContent('该导入记录已不存在或原件已被删除，列表已刷新。'));
  await waitFor(() => expect(importListCalls()).toHaveLength(2));
  await waitFor(() => expect(within(section()).queryByText('马上删除.xlsx')).toBeNull());
  expect(within(section()).getByText('仍在.xlsx')).toBeInTheDocument();
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test('F218 卸载中断下载，迟到 blob 响应不触发下载', async () => {
  const pending = deferred();
  installServer({
    listItems: [makeImport(0, { source_file_name: '卸载中断.xlsx' })],
    fileHandler: () => pending.promise,
  });
  const view = renderSection();
  await within(section()).findByText('卸载中断.xlsx');
  fireEvent.click(downloadButton('imp-0'));
  await waitFor(() => expect(fileCalls()).toHaveLength(1));
  view.unmount();

  await act(async () => {
    pending.resolve(okBlob(new Blob(['late-bytes']), {
      'Content-Disposition': 'attachment; filename="late.xlsx"',
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

test('F218 切仓中断下载并隔离迟到响应，新仓可独立下载', async () => {
  const pending = deferred();
  let fileAttempt = 0;
  installServer({
    listHandler: (_path, _options, query) => okJson({
      warehouse_id: Number(query.get('warehouse_id')),
      items: [makeImport(0, {
        warehouse_id: Number(query.get('warehouse_id')),
        source_file_name: query.get('warehouse_id') === '1' ? 'WH1-导入.xlsx' : 'WH2-导入.xlsx',
      })],
      total: 1,
      limit: 50,
      offset: 0,
    }),
    fileHandler: () => {
      fileAttempt += 1;
      if (fileAttempt === 1) return pending.promise;
      return okBlob(new Blob(['wh2-bytes']), {
        'Content-Disposition': 'attachment; filename="wh2.xlsx"',
      });
    },
  });
  const view = renderPage();
  await within(section()).findByText('WH1-导入.xlsx');
  fireEvent.click(downloadButton('imp-0'));
  await waitFor(() => expect(fileCalls()).toHaveLength(1));

  warehouseState.warehouseId = 2;
  view.rerender(
    <MemoryRouter initialEntries={['/shipyard-prewarehouse']}>
      <ShipyardPrewarehouse />
    </MemoryRouter>,
  );
  await within(section()).findByText('WH2-导入.xlsx');
  await act(async () => {
    pending.resolve(okBlob(new Blob(['late-bytes']), {
      'Content-Disposition': 'attachment; filename="late.xlsx"',
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  fireEvent.click(downloadButton('imp-0'));
  await waitForDownloadCount(1);
  expect(clickedLinks[0].download).toBe('wh2.xlsx');
  expect(importListCalls().at(-1).url.query.get('warehouse_id')).toBe('2');
  view.unmount();
});

// ── CSV export ──────────────────────────────────────────────────────────────

test('F218 导出 CSV 按已应用 q 拉全分页（非当前页），列/顺序/原值锁定，列表与分页不变', async () => {
  const listItems = [makeImport(900, { source_file_name: 'LIST-ROW.xlsx' })];
  const exportItems = Array.from({ length: 205 }, (_, index) => makeImport(index));
  exportItems[0] = makeImport(0, {
    source_file_name: '导出甲.xlsx',
    source_sheet_name: '交货明细A',
    source_file_size: 2048,
    accepted_row_count: 7,
    pallet_group_count: 8,
    item_count: 9,
    skipped_no_pallet_count: 10,
    pool_count: 11,
    pool_line_count: 12,
    imported_by: '张三',
    imported_at: '2026-12-28T10:00:00',
    import_id: 'imp-export-0',
  });
  exportItems[2] = makeImport(2, { source_file_name: '=1+1' });
  installServer({ listItems, exportItems });
  renderSection();
  await within(section()).findByText('LIST-ROW.xlsx');
  const listCallsBefore = importListCalls().length;

  // Draft keyword only: must not enter the export.
  const input = within(section()).getByLabelText('搜索导入记录');
  fireEvent.change(input, { target: { value: 'DRAFT-NOT-APPLIED' } });

  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitForDownloadCount(1);
  await waitFor(() => expect(within(section())
    .getByTestId('prewarehouse-inbound-imports-export-feedback'))
    .toHaveTextContent('已开始下载导出文件：prewarehouse-inbound-imports-'));

  const requests = exportCalls();
  expect(requests.map(({ url }) => url.query.get('offset'))).toEqual(['0', '200']);
  for (const { url, options } of requests) {
    expect(url.query.get('limit')).toBe('200');
    expect(url.query.get('warehouse_id')).toBe('1');
    expect(url.query.has('q')).toBe(false);
    expect(options.signal).toBeInstanceOf(AbortSignal);
  }
  expect(importListCalls()).toHaveLength(listCallsBefore);
  expect(importListCalls().at(-1).url.query.get('offset')).toBe('0');
  expect(within(section()).getByText('LIST-ROW.xlsx')).toBeInTheDocument();
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-inbound-imports-\d{8}-\d{6}\.csv$/);

  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(csvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toBe(
    '文件名,工作表,文件大小,接收行数,托盘组数,物资条数,未录入托盘行数,货池数,货池行数,导入人,导入时间,导入记录 ID',
  );
  expect(rows).toHaveLength(206);
  expect(rows[1]).toBe(
    '导出甲.xlsx,交货明细A,2.0 KB,7,8,9,10,11,12,张三,2026-12-28T10:00:00,imp-export-0',
  );
  expect(rows[2]).toBe(
    'delivery-1.xlsx,交货明细,2.0 KB,11,2,5,1,1,3,manager1,2026-12-28T10:00:00,imp-1',
  );
  expect(rows[3].startsWith("'=1+1,")).toBe(true);
  expect(rows[205]).toContain('delivery-204.xlsx');
  expect(rows.join('\n')).not.toContain('LIST-ROW.xlsx');
  expect(rows[0]).not.toMatch(/sha|sha256|bytes|header_row_no/i);
});

test('F218 导出中切换已应用筛选不改变在途导出快照：后续页仍按点击时的 q 拉取', async () => {
  const firstPage = deferred();
  let exportAttempt = 0;
  installServer({
    listItems: [],
    exportHandler: (path, options, query) => {
      exportAttempt += 1;
      if (query.get('q') === 'OLD') {
        if (exportAttempt === 1) return firstPage.promise;
        return okJson({
          warehouse_id: 1,
          items: [makeImport(1, { source_file_name: 'OLD-PAGE-2.xlsx' })],
          total: 201,
          limit: 200,
          offset: 200,
        });
      }
      return okJson({ warehouse_id: 1, items: [], total: 0, limit: 200, offset: 0 });
    },
  });
  renderSection();
  const input = within(section()).getByLabelText('搜索导入记录');
  fireEvent.change(input, { target: { value: 'OLD' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('q')).toBe('OLD'));

  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitFor(() => expect(exportCalls()).toHaveLength(1));

  fireEvent.change(input, { target: { value: 'NEW' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('q')).toBe('NEW'));

  await act(async () => {
    firstPage.resolve(okJson({
      warehouse_id: 1,
      items: Array.from({ length: 200 }, (_, index) => makeImport(index)),
      total: 201,
      limit: 200,
      offset: 0,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  await waitFor(() => expect(exportCalls()).toHaveLength(2));
  expect(exportCalls().map(({ url }) => url.query.get('q'))).toEqual(['OLD', 'OLD']);
  expect(exportCalls().map(({ url }) => url.query.get('offset'))).toEqual(['0', '200']);
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('delivery-0.xlsx');
  expect(rows).toHaveLength(202);
  expect(rows[201]).toContain('OLD-PAGE-2.xlsx');
  expect(rows.join('\n')).not.toContain('NEW');
  expect(importListCalls().at(-1).url.query.get('q')).toBe('NEW');
});

test('F218 导出使用当前已应用 q 而非草稿；空结果只导出表头并仍下载', async () => {
  let keywordSeen = '';
  installServer({
    listItems: [],
    exportHandler: (path, options, query) => {
      keywordSeen = query.get('q') || '';
      if (keywordSeen === 'EMPTY-NONE') {
        return okJson({ warehouse_id: 1, items: [], total: 0, limit: 200, offset: 0 });
      }
      return okJson({
        warehouse_id: 1,
        items: [makeImport(0, { source_file_name: '命中文件.xlsx' })],
        total: 1,
        limit: 200,
        offset: 0,
      });
    },
  });
  renderSection();
  const input = within(section()).getByLabelText('搜索导入记录');
  fireEvent.change(input, { target: { value: '命中' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('q')).toBe('命中'));
  expect(await within(section()).findByText('当前关键词下没有匹配的入库导入记录。'))
    .toBeInTheDocument();
  expect(keywordSeen).toBe('');
  const listCallsBefore = importListCalls().length;

  // Draft differs from the applied keyword and must not be used.
  fireEvent.change(input, { target: { value: 'DRAFT' } });
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitForDownloadCount(1);
  expect(exportCalls().at(-1).url.query.get('q')).toBe('命中');
  expect(exportCalls().at(-1).url.query.get('limit')).toBe('200');
  expect(importListCalls()).toHaveLength(listCallsBefore);
  let rows = csvRows(await downloadedCsv());
  expect(rows).toHaveLength(2);
  expect(rows[1]).toContain('命中文件.xlsx');

  fireEvent.change(input, { target: { value: 'EMPTY-NONE' } });
  fireEvent.submit(input.closest('form'));
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('q')).toBe('EMPTY-NONE'));
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitForDownloadCount(2);
  rows = csvRows(await downloadedCsv());
  expect(rows).toHaveLength(1);
  expect(rows[0]).toBe(csvHeader(i18n.t.bind(i18n)));
  expect(clickedLinks).toHaveLength(2);
});

test('F218 导出 loading/防双击；5xx 本地文案不自动重发、列表不受影响、手动重试成功', async () => {
  const pending = deferred();
  let exportAttempt = 0;
  installServer({
    listItems: [makeImport(900, { source_file_name: 'LIST-ROW.xlsx' })],
    exportHandler: () => {
      exportAttempt += 1;
      if (exportAttempt === 1) return pending.promise;
      if (exportAttempt === 2) return errorJson(500);
      return okJson({
        warehouse_id: 1,
        items: [makeImport(70, { source_file_name: '重试成功.xlsx' })],
        total: 1,
        limit: 200,
        offset: 0,
      });
    },
  });
  renderSection();
  await within(section()).findByText('LIST-ROW.xlsx');
  const button = within(section()).getByTestId('prewarehouse-inbound-imports-export');
  const feedback = () => within(section()).getByTestId('prewarehouse-inbound-imports-export-feedback');
  const listCallsBefore = importListCalls().length;

  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在导出 CSV…');
  expect(exportCalls()).toHaveLength(1);
  await act(async () => {
    pending.resolve(okJson({
      warehouse_id: 1,
      items: [makeImport(60, { source_file_name: '第一次成功.xlsx' })],
      total: 1,
      limit: 200,
      offset: 0,
    }));
    await Promise.resolve();
  });
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('第一次成功.xlsx');

  fireEvent.click(button);
  await waitFor(() => expect(feedback())
    .toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(feedback()).not.toHaveTextContent('server-secret-text');
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls()).toHaveLength(2);
  expect(clickedLinks).toHaveLength(1);
  expect(button).toBeEnabled();

  fireEvent.click(button);
  await waitForDownloadCount(2);
  expect(exportCalls()).toHaveLength(3);
  expect(csvRows(await downloadedCsv())[1]).toContain('重试成功.xlsx');
  expect(importListCalls()).toHaveLength(listCallsBefore);
  expect(within(section()).getByText('LIST-ROW.xlsx')).toBeInTheDocument();
});

test('F218 列表失败仍可导出当前仓记录；导出失败不影响列表/分页', async () => {
  installServer({
    listHandler: () => errorJson(500),
    exportItems: [makeImport(0, { source_file_name: '导出不受列表失败影响.xlsx' })],
  });
  let view = renderSection();
  await within(section()).findByTestId('prewarehouse-inbound-imports-load-error');
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('导出不受列表失败影响.xlsx');
  expect(within(section()).getByTestId('prewarehouse-inbound-imports-load-error'))
    .toHaveTextContent('入库导入记录加载失败');
  view.unmount();

  installServer({
    listItems: [makeImport(0, { source_file_name: '列表仍然完好.xlsx' })],
    exportHandler: () => errorJson(500),
  });
  view = renderSection();
  await within(section()).findByText('列表仍然完好.xlsx');
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitFor(() => expect(within(section())
    .getByTestId('prewarehouse-inbound-imports-export-feedback'))
    .toHaveTextContent('导出服务暂时不可用 → 请稍后手动重试。'));
  expect(within(section()).getByText('列表仍然完好.xlsx')).toBeInTheDocument();
  expect(clickedLinks).toHaveLength(1);
  view.unmount();
});

test('F218 导出 401/403/404/422/5xx/网络均为本地文案、不下载、不自动重发', async () => {
  const cases = [
    [401, '登录状态已失效或当前账号无权导出 → 请重新登录后再试。'],
    [403, '当前账号无权导出该列表 → 请联系管理员。'],
    [404, '导出目标不存在或已被删除 → 请刷新列表后重试。'],
    [422, '当前筛选条件无法导出 → 请检查筛选条件后重试。'],
    [500, '导出服务暂时不可用 → 请稍后手动重试。'],
  ];
  for (const [status, text] of cases) {
    installServer({
      listItems: [makeImport(0, { source_file_name: '导出错误.xlsx' })],
      exportHandler: () => errorJson(status),
    });
    const view = renderSection();
    await within(section()).findByText('导出错误.xlsx');
    fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
    const feedback = await within(section())
      .findByTestId('prewarehouse-inbound-imports-export-feedback');
    await waitFor(() => expect(feedback).toHaveTextContent(text));
    expect(feedback).not.toHaveTextContent('server-secret-text');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(exportCalls()).toHaveLength(1);
    expect(clickedLinks).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    view.unmount();
    api.get.mockClear();
  }

  installServer({
    listItems: [makeImport(0, { source_file_name: '导出网络错误.xlsx' })],
    exportHandler: () => Promise.reject(new TypeError('Failed to fetch')),
  });
  const view = renderSection();
  await within(section()).findByText('导出网络错误.xlsx');
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitFor(() => expect(within(section())
    .getByTestId('prewarehouse-inbound-imports-export-feedback'))
    .toHaveTextContent('网络异常，CSV 未导出 → 请检查网络后稍后手动重试。'));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(exportCalls()).toHaveLength(1);
  expect(clickedLinks).toHaveLength(0);
  view.unmount();
});

test('F218 导出卸载/切仓中断并隔离迟到响应，新仓独立导出', async () => {
  const unmountPending = deferred();
  installServer({
    listItems: [makeImport(0, { source_file_name: '卸载导出.xlsx' })],
    exportHandler: () => unmountPending.promise,
  });
  const firstView = renderSection();
  await within(section()).findByText('卸载导出.xlsx');
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitFor(() => expect(exportCalls()).toHaveLength(1));
  firstView.unmount();
  await act(async () => {
    unmountPending.resolve(okJson({
      warehouse_id: 1,
      items: [makeImport(0, { source_file_name: 'LATE-UNMOUNT.xlsx' })],
      total: 1,
      limit: 200,
      offset: 0,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);

  const switchPending = deferred();
  let exportAttempt = 0;
  api.get.mockClear();
  installServer({
    listItems: [makeImport(0, { source_file_name: '切仓导出.xlsx' })],
    exportHandler: (_path, _options, query) => {
      exportAttempt += 1;
      if (exportAttempt === 1) return switchPending.promise;
      return okJson({
        warehouse_id: Number(query.get('warehouse_id')),
        items: [makeImport(2, { source_file_name: 'WH2-EXPORT.xlsx' })],
        total: 1,
        limit: 200,
        offset: 0,
      });
    },
  });
  const view = renderPage();
  await within(section()).findByText('切仓导出.xlsx');
  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitFor(() => expect(exportCalls()).toHaveLength(1));
  warehouseState.warehouseId = 2;
  view.rerender(
    <MemoryRouter initialEntries={['/shipyard-prewarehouse']}>
      <ShipyardPrewarehouse />
    </MemoryRouter>,
  );
  await waitFor(() => expect(importListCalls().at(-1).url.query.get('warehouse_id')).toBe('2'));
  await act(async () => {
    switchPending.resolve(okJson({
      warehouse_id: 1,
      items: [makeImport(0, { source_file_name: 'LATE-OLD-WAREHOUSE.xlsx' })],
      total: 1,
      limit: 200,
      offset: 0,
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);

  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitForDownloadCount(1);
  expect(exportCalls().at(-1).url.query.get('warehouse_id')).toBe('2');
  const rows = csvRows(await downloadedCsv());
  expect(rows[1]).toContain('WH2-EXPORT.xlsx');
  expect(rows.join('\n')).not.toContain('LATE-OLD-WAREHOUSE');
  view.unmount();
});

// ── Permissions and English ─────────────────────────────────────────────────

test('F218 读权限门控：无读权限隐藏导出与下载；VIEWER 有 inbound 读权可见可用（不要求写角色）', async () => {
  installServer({
    listItems: [makeImport(0, { source_file_name: '权限行.xlsx' })],
  });
  let view = renderSection({ canRead: false });
  await within(section()).findByText('权限行.xlsx');
  expect(within(section()).queryByTestId('prewarehouse-inbound-imports-export')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-inbound-import-download-imp-0')).toBeNull();
  view.unmount();

  authState.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
  view = renderPage();
  await within(section()).findByText('权限行.xlsx');
  expect(screen.queryByTestId('prewarehouse-inbound-imports-export')).toBeNull();
  expect(screen.queryByTestId('prewarehouse-inbound-import-download-imp-0')).toBeNull();
  view.unmount();

  authState.user = { role: 'VIEWER', allowed_pages: ['inbound'] };
  view = renderPage();
  await within(section()).findByText('权限行.xlsx');
  expect(screen.getByTestId('prewarehouse-inbound-imports-export')).toBeInTheDocument();
  expect(screen.getByTestId('prewarehouse-inbound-import-download-imp-0')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('prewarehouse-inbound-import-download-imp-0'));
  await waitForDownloadCount(1);
  expect(screen.queryByRole('button', { name: '导入交货明细' })).toBeNull();
  view.unmount();
});

test('F218 英文本地化：表头/按钮/状态文案与英文导出表头', async () => {
  await i18n.changeLanguage('en');
  installServer({
    listItems: [makeImport(0, {
      source_file_name: 'report.xlsx',
      source_sheet_name: 'Sheet1',
      imported_by: 'manager1',
    })],
  });
  renderSection();
  await within(section()).findByText('report.xlsx');
  expect(within(section()).getByRole('heading', { name: 'Inbound import history' }))
    .toBeInTheDocument();
  expect(within(section()).getAllByRole('columnheader').map((node) => node.textContent))
    .toEqual([
      'File name',
      'Accepted rows',
      'Imported by',
      'Imported at',
      'Actions',
    ]);
  expect(within(section()).getByTestId('prewarehouse-inbound-imports-export'))
    .toHaveTextContent('Export CSV');
  expect(within(section()).getByTestId('prewarehouse-inbound-import-download-imp-0'))
    .toHaveTextContent('Download original');

  fireEvent.click(within(section()).getByTestId('prewarehouse-inbound-imports-export'));
  await waitForDownloadCount(1);
  expect(clickedLinks[0].download).toMatch(/^prewarehouse-inbound-imports-\d{8}-\d{6}\.csv$/);
  const rows = csvRows(await downloadedCsv());
  expect(rows[0]).toBe(csvHeader(i18n.t.bind(i18n)));
  expect(rows[0]).toContain('File name,Worksheet,File size');
  expect(rows[1]).toContain('report.xlsx,Sheet1,2.0 KB');
});

test('F218 页面保留现有托盘组列表与 F216 托盘组导出，且上传成功提示不因新分区重置', async () => {
  const groups = [{
    group_id: 'grp-1',
    ship_no: 'H-218',
    pallet_no: 'P-218',
    actual_storage_location: 'A-01',
    item_count: 3,
    listed_quantity_total: '10.0000',
    actual_quantity_total: '8.0000',
  }];
  server.handler = (path) => {
    const { pathname, query } = urlOf(path);
    if (pathname === '/shipyard/prewarehouse/pallet-groups') {
      if (query.get('limit') === '200') {
        return okJson({ pallet_groups: groups, total: 1, limit: 200, offset: 0 });
      }
      return okJson({ pallet_groups: groups, total: 1, limit: 50, offset: 0 });
    }
    if (pathname === IMPORTS_PATH) {
      if (query.get('limit') === '200') {
        return okJson({ items: [makeImport(0)], total: 1, limit: 200, offset: 0 });
      }
      return okJson({ items: [makeImport(0, { source_file_name: '新分区文件.xlsx' })], total: 1, limit: 50, offset: 0 });
    }
    return okJson({});
  };
  api.postForm.mockResolvedValue(okJson({
    pallet_group_count: 1,
    item_count: 2,
    pool_count: 0,
    pool_line_count: 0,
  }, 201));
  renderPage();
  await screen.findByText('P-218');
  await within(section()).findByText('新分区文件.xlsx');

  // Existing pallet export still works and stays independent from the new section.
  fireEvent.click(screen.getByTestId('prewarehouse-pallet-groups-export'));
  await waitForDownloadCount(1);
  expect(csvRows(await downloadedCsv())[1]).toContain('P-218');

  // Existing upload success notice still renders and the new section keeps its rows.
  fireEvent.click(screen.getByRole('button', { name: '导入交货明细' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('交货明细文件（.xlsx）'), {
    target: {
      files: [new File(['xlsx-bytes'], 'again.xlsx', {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      })],
    },
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '导入' }));
  expect(await screen.findByTestId('prewarehouse-import-notice')).toBeInTheDocument();
  expect(within(section()).getByText('新分区文件.xlsx')).toBeInTheDocument();
  expect(screen.getByText('P-218')).toBeInTheDocument();
});

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const runtime = vi.hoisted(() => ({
  user: { role: 'ADMIN' },
  warehouseId: 1,
  warehouse: { warehouse_id: 1, warehouse_name: '甲仓' },
  warehouses: [{ warehouse_id: 1, warehouse_name: '甲仓' }],
}));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: runtime.user }),
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({
    warehouseId: runtime.warehouseId,
    warehouse: runtime.warehouse,
    warehouses: runtime.warehouses,
  }),
}));

import i18n, { changeLocale } from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseDailyNeeds from '../pages/ShipyardPrewarehouseDailyNeeds.jsx';
import {
  DAILY_CONTENT_FIELDS,
  DAILY_SITE_FIELDS,
  buildDailyNeedsCsvColumns,
} from '../utils/shipyardDailyNeeds.js';

const PAGE = '/shipyard-prewarehouse/daily-needs';
const PRE = '/shipyard/prewarehouse';
const DAILY = `${PRE}/daily-needs`;
const IMPORT_PATH = `${DAILY}/import`;
const RESOURCES = `${PRE}/delivery-resources`;
const WORKERS = `${PRE}/delivery-workers`;
const EDITABLE = ['DRAFT', 'REJECTED'];
const CONTENT_FIELD_SET = new Set(DAILY_CONTENT_FIELDS);
const SITE_FIELD_SET = new Set(DAILY_SITE_FIELDS);
const FIXED_TIME = '2026-12-28T08:00:00+08:00';
const IMPORT_SUCCESS_TEXT = '新导入的行是草稿';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(clone(payload)),
  };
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

function makeMaster(id, name, isActive = true) {
  return {
    id,
    warehouse_id: 1,
    name,
    remark: null,
    is_active: isActive,
    created_at: FIXED_TIME,
    updated_at: FIXED_TIME,
  };
}

function defaultResources() {
  return [makeMaster('res-1', '叉车A'), makeMaster('res-2', '叉车B')];
}

function defaultWorkers() {
  return [makeMaster('worker-1', '张三'), makeMaster('worker-2', '李四')];
}

function makeNeed(id, overrides = {}) {
  return {
    id,
    warehouse_id: 1,
    version: 1,
    attempt_no: 0,
    application_status: 'DRAFT',
    ship_no: `SHIP-${id}`,
    pallet_no: `PALLET-${id}`,
    section_no: 'SEC-01',
    pallet_name: '托盘甲',
    work_order_status: '未开工',
    applicant_name: '申请人',
    department: '生产部',
    delivery_address: '一号门',
    contact_name: '联系人',
    contact_phone: '13800000000',
    demand_window_text: '明日 08:00-10:00',
    arrival_status: '未到',
    confirmation_status: '未确认',
    confirmed_by: null,
    completed_at: null,
    submitted_by: null,
    submitted_at: null,
    decided_by: null,
    decided_at: null,
    decision_note: null,
    rejection_reason: null,
    created_by: '测试员',
    updated_by: '测试员',
    created_at: FIXED_TIME,
    updated_at: FIXED_TIME,
    assignments: [],
    ...overrides,
  };
}

function defaultNeeds() {
  return [
    makeNeed('need-draft', {
      ship_no: 'SHIP-DRAFT',
      pallet_no: 'PALLET-DRAFT',
      applicant_name: '草稿申请人',
      assignments: [
        { resource_id: 'res-1', worker_id: 'worker-1', resource_name: '叉车A', worker_name: '张三' },
      ],
    }),
    makeNeed('need-rejected', {
      ship_no: 'SHIP-REJECTED',
      pallet_no: 'PALLET-REJECTED',
      applicant_name: '驳回申请人',
      application_status: 'REJECTED',
      attempt_no: 1,
      rejection_reason: '<img src=x onerror=alert(1)>数量不符',
      assignments: [
        { resource_id: 'res-2', worker_id: 'worker-2', resource_name: '叉车B', worker_name: '李四' },
      ],
    }),
    makeNeed('need-pending', {
      ship_no: 'SHIP-PENDING',
      pallet_no: 'PALLET-PENDING',
      application_status: 'PENDING',
      attempt_no: 1,
      assignments: [
        { resource_id: 'res-2', worker_id: 'worker-2', resource_name: '叉车B', worker_name: '李四' },
      ],
    }),
    makeNeed('need-approved', {
      ship_no: 'SHIP-APPROVED',
      pallet_no: 'PALLET-APPROVED',
      application_status: 'APPROVED',
      attempt_no: 1,
      assignments: [
        { resource_id: 'res-1', worker_id: 'worker-1', resource_name: '叉车A', worker_name: '张三' },
      ],
    }),
  ];
}

function importResult(overrides = {}) {
  return {
    warehouse_id: 1,
    file_name: 'daily.xlsx',
    sheets_processed: ['Sheet1', '管电', '铁舾'],
    rows_read: 58,
    merged_rows: 40,
    created: 2,
    updated: 1,
    unchanged: 3,
    locked_preserved: 0,
    assignments_updated: 1,
    warnings: [],
    ...overrides,
  };
}

function installServer(config = {}) {
  const state = {
    needs: clone(config.needs ?? defaultNeeds()),
    resources: clone(config.resources ?? defaultResources()),
    workers: clone(config.workers ?? defaultWorkers()),
  };
  const calls = [];
  const faults = [];
  let importHandler = config.importHandler || (() => jsonResponse(importResult()));

  function findMaster(kind, id) {
    const list = kind === 'resource' ? state.resources : state.workers;
    return list.find((item) => item.id === id) || null;
  }

  function listNeeds(url) {
    const warehouseId = Number(url.searchParams.get('warehouse_id'));
    const status = url.searchParams.get('application_status') || '';
    const shipNo = url.searchParams.get('ship_no') || '';
    const palletNo = url.searchParams.get('pallet_no') || '';
    const keyword = (url.searchParams.get('q') || '').toLowerCase();
    let items = state.needs.filter((item) => item.warehouse_id === warehouseId);
    if (status) items = items.filter((item) => item.application_status === status);
    if (shipNo) items = items.filter((item) => item.ship_no === shipNo);
    if (palletNo) items = items.filter((item) => item.pallet_no === palletNo);
    if (keyword) {
      items = items.filter((item) => DAILY_CONTENT_FIELDS.some(
        (field) => String(item[field] ?? '').toLowerCase().includes(keyword),
      ));
    }
    const total = items.length;
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    return jsonResponse({ items: clone(items.slice(offset, offset + limit)), total });
  }

  function listMasters(kind, url) {
    const warehouseId = Number(url.searchParams.get('warehouse_id'));
    const items = state[kind].filter((item) => item.warehouse_id === warehouseId);
    return jsonResponse({ items: clone(items), total: items.length });
  }

  function route(method, url, body) {
    const pathname = url.pathname;
    if (!pathname.startsWith(PRE)) throw new Error(`Unexpected API path: ${method} ${pathname}`);
    const suffix = pathname.slice(PRE.length);
    if (method === 'GET' && suffix === '/daily-needs') return listNeeds(url);
    if (method === 'GET' && suffix === '/delivery-resources') return listMasters('resources', url);
    if (method === 'GET' && suffix === '/delivery-workers') return listMasters('workers', url);

    const needMatch = /^\/daily-needs\/([^/]+)(?:\/(.+))?$/.exec(suffix);
    if (!needMatch) throw new Error(`Unexpected API request: ${method} ${pathname}`);
    const id = decodeURIComponent(needMatch[1]);
    const action = needMatch[2] || '';
    const need = state.needs.find((item) => item.id === id);
    if (!need) return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 404);

    if (method === 'PATCH' && !action) {
      if (!EDITABLE.includes(need.application_status)) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR', reason: 'APPLICATION_LOCKED' }, 409);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length === 0
        || Object.keys(body).some((field) => !CONTENT_FIELD_SET.has(field))) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
      }
      for (const [field, raw] of Object.entries(body)) {
        if (raw !== null && typeof raw !== 'string') {
          return jsonResponse({ error: 'SECRET_BACKEND_ERROR', field }, 422);
        }
        const trimmed = raw === null ? null : raw.trim();
        need[field] = trimmed === '' ? null : trimmed;
      }
      if (!String(need.ship_no ?? '').trim()) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR', field: 'ship_no' }, 422);
      }
      if (!String(need.pallet_no ?? '').trim()) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR', field: 'pallet_no' }, 422);
      }
      need.version += 1;
      need.updated_at = FIXED_TIME;
      return jsonResponse(need);
    }

    if (method === 'PATCH' && action === 'site-status') {
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length === 0
        || Object.keys(body).some((field) => !SITE_FIELD_SET.has(field))) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
      }
      for (const [field, raw] of Object.entries(body)) {
        need[field] = raw === null ? null : String(raw).trim() || null;
      }
      need.version += 1;
      need.updated_at = FIXED_TIME;
      return jsonResponse(need);
    }

    if (method === 'PUT' && action === 'assignments') {
      if (!EDITABLE.includes(need.application_status)) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR', reason: 'APPLICATION_LOCKED' }, 409);
      }
      if (!body || !Array.isArray(body.assignments) || body.assignments.length === 0) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
      }
      const seen = new Set();
      const next = [];
      for (const pair of body.assignments) {
        if (!pair || Object.keys(pair).some((field) => !['resource_id', 'worker_id'].includes(field))) {
          return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
        }
        const key = `${pair.resource_id}\u0000${pair.worker_id}`;
        if (seen.has(key)) return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
        seen.add(key);
        const resource = findMaster('resource', pair.resource_id);
        const worker = findMaster('worker', pair.worker_id);
        if (!resource || !worker || !resource.is_active || !worker.is_active) {
          return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
        }
        next.push({
          resource_id: pair.resource_id,
          worker_id: pair.worker_id,
          resource_name: resource.name,
          worker_name: worker.name,
        });
      }
      need.assignments = next;
      need.version += 1;
      need.updated_at = FIXED_TIME;
      return jsonResponse(need);
    }

    if (method === 'POST' && action === 'application/submit') {
      if (!EDITABLE.includes(need.application_status)) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR', reason: 'NOT_EDITABLE' }, 409);
      }
      if (!Array.isArray(need.assignments) || need.assignments.length === 0) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR', reason: 'ASSIGNMENTS_REQUIRED' }, 409);
      }
      if (body && typeof body === 'object' && Object.keys(body).length > 0) {
        return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 422);
      }
      need.application_status = 'PENDING';
      need.attempt_no = Number(need.attempt_no || 0) + 1;
      need.rejection_reason = null;
      need.decided_by = null;
      need.decided_at = null;
      need.decision_note = null;
      need.version += 1;
      need.updated_at = FIXED_TIME;
      return jsonResponse(need);
    }

    throw new Error(`Unexpected API request: ${method} ${pathname}`);
  }

  async function handle(method, path, body, options = {}) {
    const url = new URL(path, 'http://mock.local');
    calls.push({
      method,
      path,
      pathname: url.pathname,
      url,
      body,
      options,
      signal: options?.signal,
    });
    const faultIndex = faults.findIndex((fault) => {
      if (fault.method !== method) return false;
      if (typeof fault.matcher === 'string') return url.pathname === fault.matcher;
      return fault.matcher(url, method, body);
    });
    if (faultIndex >= 0) {
      const [fault] = faults.splice(faultIndex, 1);
      if (fault.network) throw new TypeError('Failed to fetch SECRET_NETWORK_DETAIL');
      return jsonResponse(
        fault.payload ?? { error: 'SECRET_BACKEND_ERROR', message: 'SECRET_BACKEND_ERROR' },
        fault.status ?? 500,
      );
    }
    return route(method, url, body);
  }

  async function handleForm(method, path, formData, options = {}) {
    const url = new URL(path, 'http://mock.local');
    calls.push({
      method,
      path,
      pathname: url.pathname,
      url,
      formData,
      options,
      signal: options?.signal,
    });
    const faultIndex = faults.findIndex((fault) => (
      fault.method === 'POSTFORM' && url.pathname === fault.matcher
    ));
    if (faultIndex >= 0) {
      const [fault] = faults.splice(faultIndex, 1);
      if (fault.network) throw new TypeError('Failed to fetch SECRET_NETWORK_DETAIL');
      return jsonResponse(
        fault.payload ?? { error: 'SECRET_BACKEND_ERROR', message: 'SECRET_BACKEND_ERROR' },
        fault.status ?? 500,
      );
    }
    return importHandler(formData, options);
  }

  server = {
    state,
    calls,
    handle,
    handleForm,
    setImportHandler(handler) {
      importHandler = handler;
    },
    fault(method, matcher, fault = {}) {
      faults.push({ method, matcher, ...fault });
    },
  };
  for (const mock of Object.values(api)) mock.mockReset();
  api.get.mockImplementation((path, options) => server.handle('GET', path, undefined, options));
  api.post.mockImplementation((path, body, options) => server.handle('POST', path, body, options));
  api.patch.mockImplementation((path, body, options) => server.handle('PATCH', path, body, options));
  api.put.mockImplementation((path, body, options) => server.handle('PUT', path, body, options));
  api.postForm.mockImplementation((path, formData, options) => (
    server.handleForm('POST', path, formData, options)
  ));
  api.delete.mockImplementation((path) => server.handle('DELETE', path));
  return server;
}

let server;

function pageTree() {
  return (
    <MemoryRouter initialEntries={[PAGE]}>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>
  );
}

function renderPage() {
  return render(pageTree());
}

function changeValue(element, value) {
  fireEvent.change(element, { target: { value } });
}

function callsTo(method, suffix) {
  return server.calls.filter((call) => (
    call.method === method && call.pathname.endsWith(suffix)
  ));
}

function selectFile(name = 'daily.xlsx') {
  const input = screen.getByTestId('daily-needs-import-file');
  const file = new File(['xlsx'], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

async function waitForTable(focusId = 'need-draft') {
  await screen.findByTestId('daily-needs-table');
  if (focusId) {
    await waitFor(() => {
      if (screen.queryByTestId(`daily-need-save-${focusId}`) || screen.queryByTestId(`daily-need-view-${focusId}`)) {
        expect(screen.getByTestId(`daily-need-row-${focusId}`)).toBeInTheDocument();
      }
    });
  }
}

async function waitForMasters(id = 'need-draft') {
  await screen.findByTestId('daily-needs-table');
  await waitFor(() => {
    const select = screen.queryByTestId(`daily-need-resource-${id}-1`);
    if (select) expect(select).toBeEnabled();
  });
}

function asViewer() {
  runtime.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
}

function rowInputs(id) {
  return {
    ship: screen.getByTestId(`daily-need-input-${id}-ship_no`),
    pallet: screen.getByTestId(`daily-need-input-${id}-pallet_no`),
    applicant: screen.getByTestId(`daily-need-input-${id}-applicant_name`),
    department: screen.getByTestId(`daily-need-input-${id}-department`),
    demand: screen.getByTestId(`daily-need-input-${id}-demand_window_text`),
  };
}

beforeEach(() => {
  runtime.user = { role: 'ADMIN' };
  runtime.warehouseId = 1;
  runtime.warehouse = { warehouse_id: 1, warehouse_name: '甲仓' };
  runtime.warehouses = [{ warehouse_id: 1, warehouse_name: '甲仓' }];
  for (const mock of Object.values(api)) mock.mockReset();
});

afterEach(async () => {
  cleanup();
  await changeLocale('zh-CN');
});

describe('F227 日需表导入入口', () => {
  it('导入入口仅写角色可见：VIEWER 无按钮/文件输入且不请求基础资料；OUTBOUND 可见', async () => {
    asViewer();
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.queryByTestId('daily-needs-import')).toBeNull();
    expect(screen.queryByTestId('daily-needs-import-file')).toBeNull();
    expect(callsTo('GET', '/delivery-resources')).toHaveLength(0);
    expect(callsTo('GET', '/delivery-workers')).toHaveLength(0);
    expect(api.postForm).not.toHaveBeenCalled();

    cleanup();
    runtime.user = { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] };
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.getByTestId('daily-needs-import')).toHaveTextContent('导入日需表');
    expect(screen.getByTestId('daily-needs-import-file')).toHaveAttribute('accept', '.xlsx');
    expect(screen.getByTestId('daily-needs-new')).toHaveTextContent('手工补录');
  });

  it('非 xlsx 本地拦截；xlsx 以 multipart(file+当前仓库) 上传，显示结果/warnings 并刷新且保留筛选', async () => {
    installServer();
    const deferredImport = deferred();
    server.setImportHandler(() => deferredImport.promise);
    renderPage();
    await waitForMasters();

    changeValue(screen.getByTestId('daily-needs-filter-ship-no'), 'SHIP-DRAFT');
    fireEvent.click(screen.getByTestId('daily-needs-filter-submit'));
    await screen.findByTestId('daily-needs-table');
    const listBefore = callsTo('GET', '/daily-needs').length;

    selectFile('notes.txt');
    await screen.findByTestId('daily-needs-import-error');
    expect(screen.getByTestId('daily-needs-import-error')).toHaveTextContent('请选择 .xlsx 格式的日需表文件');
    expect(api.postForm).not.toHaveBeenCalled();

    const file = selectFile('daily.xlsx');
    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('daily-needs-import')).toBeDisabled();
    expect(screen.getByTestId('daily-needs-import')).toHaveTextContent('正在导入');
    expect(screen.getByTestId('daily-needs-import-cancel')).toBeInTheDocument();
    const [path, formData, options] = api.postForm.mock.calls[0];
    expect(path).toBe(IMPORT_PATH);
    expect(formData.get('warehouse_id')).toBe('1');
    expect(formData.get('file').name).toBe('daily.xlsx');
    expect(formData.get('file')).toBe(file);
    expect(options.signal).toBeInstanceOf(AbortSignal);

    await act(async () => {
      deferredImport.resolve(jsonResponse(importResult({
        warnings: [
          { sheet: '管电', row: 12, field: 'arrival_status', code: 'unmatched', message: '需人工确认现场状态' },
        ],
      })));
      await Promise.resolve();
    });

    const result = await screen.findByTestId('daily-needs-import-result');
    expect(result).toHaveTextContent('导入结果');
    expect(screen.getByTestId('daily-needs-import-count-created')).toHaveTextContent('新增：2');
    expect(screen.getByTestId('daily-needs-import-count-updated')).toHaveTextContent('更新：1');
    expect(screen.getByTestId('daily-needs-import-count-unchanged')).toHaveTextContent('未变化：3');
    expect(screen.getByTestId('daily-needs-import-count-locked_preserved')).toHaveTextContent('锁定保留：0');
    expect(screen.getByTestId('daily-needs-import-count-assignments_updated')).toHaveTextContent('资源更新：1');
    expect(screen.getByTestId('daily-needs-import-warnings')).toHaveTextContent('需人工处理（1）');
    expect(screen.getByTestId('daily-needs-import-warning-0'))
      .toHaveTextContent('管电 第 12 行 · 现场状态：需人工确认现场状态');
    expect(result).toHaveTextContent(IMPORT_SUCCESS_TEXT);
    expect(screen.getByTestId('daily-needs-import-sheets')).toHaveTextContent('Sheet1');
    expect(screen.getByTestId('daily-needs-import')).toBeEnabled();

    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listBefore);
    });
    const refreshed = callsTo('GET', '/daily-needs').at(-1);
    expect(refreshed.url.searchParams.get('ship_no')).toBe('SHIP-DRAFT');
    expect(refreshed.url.searchParams.get('offset')).toBe('0');
    expect(screen.getByTestId('daily-needs-import-result')).toBeInTheDocument();
  });

  it('导入全 unchanged 也显示真实 0 结果与无 warning 文案，不造数', async () => {
    installServer();
    server.setImportHandler(() => jsonResponse(importResult({
      created: 0,
      updated: 0,
      unchanged: 0,
      locked_preserved: 0,
      assignments_updated: 0,
      warnings: [],
      sheets_processed: ['Sheet1'],
    })));
    renderPage();
    await waitForMasters();
    selectFile();
    const result = await screen.findByTestId('daily-needs-import-result');
    expect(screen.getByTestId('daily-needs-import-count-created')).toHaveTextContent('新增：0');
    expect(screen.getByTestId('daily-needs-import-count-unchanged')).toHaveTextContent('未变化：0');
    expect(result).toHaveTextContent('无需要人工处理的项');
    expect(screen.getByTestId('daily-needs-import-warnings')).toHaveTextContent('需人工处理（0）');
  });

  it('上传中防双击；取消导入中止请求，迟到成功响应不落 UI', async () => {
    installServer();
    const gate = deferred();
    server.setImportHandler(() => gate.promise);
    renderPage();
    await waitForMasters();

    selectFile('daily.xlsx');
    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(1));
    selectFile('daily.xlsx');
    fireEvent.click(screen.getByTestId('daily-needs-import'));
    await Promise.resolve();
    expect(api.postForm).toHaveBeenCalledTimes(1);
    const signal = api.postForm.mock.calls[0][2].signal;
    expect(screen.getByTestId('daily-needs-import')).toBeDisabled();

    fireEvent.click(screen.getByTestId('daily-needs-import-cancel'));
    await waitFor(() => expect(signal.aborted).toBe(true));
    expect(screen.getByTestId('daily-needs-import')).toBeEnabled();
    expect(screen.queryByTestId('daily-needs-import-result')).toBeNull();
    expect(screen.getByTestId('daily-needs-success')).toHaveTextContent('已取消导入');

    await act(async () => {
      gate.resolve(jsonResponse(importResult()));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('daily-needs-import-result')).toBeNull();
    expect(screen.getByTestId('daily-needs-import')).toBeEnabled();
  });

  it('切仓/卸载中止导入并按仓库隔离迟到响应，新仓独立导入', async () => {
    installServer({
      needs: defaultNeeds().concat([makeNeed('need-wh2', { warehouse_id: 2 })]),
    });
    const gate = deferred();
    server.setImportHandler((formData) => (
      formData.get('warehouse_id') === '1' ? gate.promise : jsonResponse(importResult({ warehouse_id: 2 }))
    ));
    const view = renderPage();
    await waitForMasters();
    selectFile('wh1.xlsx');
    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(1));
    const oldSignal = api.postForm.mock.calls[0][2].signal;

    runtime.warehouseId = 2;
    runtime.warehouse = { warehouse_id: 2, warehouse_name: '乙仓' };
    runtime.warehouses = [
      { warehouse_id: 1, warehouse_name: '甲仓' },
      { warehouse_id: 2, warehouse_name: '乙仓' },
    ];
    view.rerender(pageTree());
    expect(oldSignal.aborted).toBe(true);
    await waitFor(() => {
      expect(callsTo('GET', '/delivery-resources').at(-1).url.searchParams.get('warehouse_id')).toBe('2');
    });

    await act(async () => {
      gate.resolve(jsonResponse(importResult({ file_name: 'late.xlsx' })));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByTestId('daily-needs-import-result')).toBeNull();

    selectFile('wh2.xlsx');
    await waitFor(() => expect(api.postForm).toHaveBeenCalledTimes(2));
    expect(api.postForm.mock.calls[1][1].get('warehouse_id')).toBe('2');
    await screen.findByTestId('daily-needs-import-result');
  });

  it('导入失败 400/401/403/409/413/415/422/5xx/网络均为本地文案、不自动重发、不回显服务端原文；422 只做本地定位', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const listGetsBefore = callsTo('GET', '/daily-needs').length;
    const cases = [
      [400, '导入文件校验失败，请检查文件格式与内容后重试。'],
      [401, '登录已失效，请重新登录后重试。'],
      [403, '当前账号没有此操作的权限，请联系管理员。'],
      [409, '数据状态已变化，已刷新最新状态，请确认后重试。'],
      [413, '导入文件过大，请减小文件后重试。'],
      [415, '仅支持导入 .xlsx 文件。'],
      [422, '导入文件结构有误，请检查表头、行与字段后重试。'],
      [500, '操作失败，请稍后重试。'],
    ];
    for (const [status, text] of cases) {
      server.fault('POSTFORM', IMPORT_PATH, {
        status,
        payload: {
          error: 'SECRET_BACKEND_ERROR',
          message: 'SECRET_BACKEND_ERROR',
          details: {
            sheet: '管电',
            row: 7,
            field: 'arrival_status',
            code: 'header_invalid',
            message: 'SECRET_BACKEND_ERROR',
            value: 'SECRET_VALUE',
          },
        },
      });
      selectFile(`fail-${status}.xlsx`);
      const error = await screen.findByTestId('daily-needs-import-error');
      await waitFor(() => expect(error).toHaveTextContent(text));
      expect(error).not.toHaveTextContent('SECRET');
      expect(document.body.textContent).not.toContain('SECRET_VALUE');
      if (status === 422) {
        expect(error).toHaveTextContent('管电');
        expect(error).toHaveTextContent('第 7 行');
        expect(error).toHaveTextContent('现场状态');
      }
      expect(screen.getByTestId('daily-need-row-need-draft')).toBeInTheDocument();
      expect(callsTo('GET', '/daily-needs')).toHaveLength(listGetsBefore);
    }
    const attemptsBeforeNetwork = api.postForm.mock.calls.length;
    server.fault('POSTFORM', IMPORT_PATH, { network: true });
    selectFile('network.xlsx');
    await waitFor(() => expect(screen.getByTestId('daily-needs-import-error'))
      .toHaveTextContent('网络连接失败，请检查网络后重试。'));
    expect(api.postForm.mock.calls.length).toBe(attemptsBeforeNetwork + 1);
    expect(screen.getByTestId('daily-need-row-need-draft')).toBeInTheDocument();
  });

  it('导入成功响应缺失计数或非 JSON 时按本地失败处理', async () => {
    installServer();
    server.setImportHandler(() => jsonResponse({ created: 'many' }));
    renderPage();
    await waitForMasters();
    selectFile();
    await waitFor(() => expect(screen.getByTestId('daily-needs-import-error'))
      .toHaveTextContent('操作失败，请稍后重试。'));
    expect(screen.queryByTestId('daily-needs-import-result')).toBeNull();
  });
});

describe('F227 日需表真实列格式与 CSV', () => {
  it('表头固定 21 客户列真实顺序、系统列靠右、第 4 组资源列插在配送员3与确认人之间；PENDING/APPROVED 内容只读、现场可改', async () => {
    installServer({
      needs: [
        makeNeed('need-draft', {
          assignments: [
            { resource_id: 'res-1', worker_id: 'worker-1', resource_name: '叉车A', worker_name: '张三' },
            { resource_id: 'res-2', worker_id: 'worker-2', resource_name: '叉车B', worker_name: '李四' },
            { resource_id: 'res-1', worker_id: 'worker-2', resource_name: '叉车A', worker_name: '李四' },
            { resource_id: 'res-2', worker_id: 'worker-1', resource_name: '叉车B', worker_name: '张三' },
          ],
        }),
        ...defaultNeeds().slice(2),
      ],
    });
    renderPage();
    await waitForTable();
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers).toEqual([
      '工程号', '分段号', '托盘号', '托盘名称', '工单状态', '现场状态',
      '申请人', '部门', '配送地址', '联系人', '手机号', '需求时间',
      '配送资源1', '配送员1', '配送资源2', '配送员2', '配送资源3', '配送员3',
      '配送资源4', '配送员4', '确认人', '完成时间', '确认状态',
      '申请状态', '出库联动 / 关联出库单', '驳回原因', '更新时间', '操作',
    ]);
    expect(headers).not.toContain('到货状态');
    expect(headers.indexOf('配送资源4')).toBe(headers.indexOf('配送员3') + 1);
    expect(headers.indexOf('确认人')).toBe(headers.indexOf('配送员4') + 1);
    expect(screen.getByTestId('daily-need-site-input-need-draft-arrival_status')).toBeInTheDocument();

    for (const id of ['need-pending', 'need-approved']) {
      expect(screen.queryByTestId(`daily-need-input-${id}-ship_no`)).toBeNull();
      expect(screen.queryByTestId(`daily-need-save-${id}`)).toBeNull();
      expect(screen.queryByTestId(`daily-need-submit-${id}`)).toBeNull();
      expect(screen.queryByTestId(`daily-need-add-assignment-${id}`)).toBeNull();
      expect(screen.queryByTestId(`daily-need-resource-${id}-1`)).toBeNull();
      expect(screen.queryByTestId(`daily-need-worker-${id}-1`)).toBeNull();
      expect(screen.queryByTestId('approve-application')).toBeNull();
      expect(screen.queryByTestId('open-reject')).toBeNull();
      expect(screen.getByTestId(`daily-need-row-${id}`)).toHaveTextContent(
        id === 'need-pending' ? 'SHIP-PENDING' : 'SHIP-APPROVED',
      );
      expect(screen.getByTestId(`daily-need-site-input-${id}-arrival_status`)).toBeInTheDocument();
      expect(screen.getByTestId(`daily-need-view-${id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`daily-need-site-save-${id}`)).toBeDisabled();
    }
    expect(screen.getByTestId('daily-need-cell-need-approved-status')).toHaveTextContent('已同意');
  });

  it('CSV 新列：客户 21 列 + 系统列，多组资源按实际列展开，操作列不导出', async () => {
    await changeLocale('zh-CN');
    const columns = buildDailyNeedsCsvColumns(i18n.t.bind(i18n), 4);
    const labels = columns.map((column) => column.label);
    expect(labels).toEqual([
      '工程号', '分段号', '托盘号', '托盘名称', '工单状态', '现场状态',
      '申请人', '部门', '配送地址', '联系人', '手机号', '需求时间',
      '配送资源1', '配送员1', '配送资源2', '配送员2', '配送资源3', '配送员3',
      '配送资源4', '配送员4', '确认人', '完成时间', '确认状态',
      '申请状态', '出库联动', '关联出库单', '更新时间', '驳回原因',
    ]);
    expect(labels).not.toContain('操作');
    const row = makeNeed('need-csv', {
      ship_no: 'SHIP-CSV',
      section_no: 'SEC-9',
      pallet_no: 'PALLET-CSV',
      pallet_name: '托盘九',
      applicant_name: '申请人九',
      department: '部门九',
      delivery_address: '地址九',
      contact_name: '联系人九',
      contact_phone: '13900000009',
      demand_window_text: '明天',
      work_order_status: '完工',
      arrival_status: '前置仓',
      confirmed_by: '确认人九',
      completed_at: '2026-12-28T10:00:00+08:00',
      confirmation_status: '已确认',
      application_status: 'APPROVED',
      outbound_order_id: 'order-9',
      outbound_logistics_status: 'LOADED',
      rejection_reason: '原因九',
      assignments: [
        { resource_id: 'r1', worker_id: 'w1', resource_name: '资源一', worker_name: '配送一' },
        { resource_id: 'r2', worker_id: 'w2', resource_name: '资源二', worker_name: '配送二' },
        { resource_id: 'r3', worker_id: 'w3', resource_name: '资源三', worker_name: '配送三' },
        { resource_id: 'r4', worker_id: 'w4', resource_name: '资源四', worker_name: '配送四' },
      ],
    });
    const values = columns.map((column) => column.value(row));
    expect(values.slice(0, 12)).toEqual([
      'SHIP-CSV', 'SEC-9', 'PALLET-CSV', '托盘九', '完工', '前置仓',
      '申请人九', '部门九', '地址九', '联系人九', '13900000009', '明天',
    ]);
    expect(values.slice(12, 20)).toEqual([
      '资源一', '配送一', '资源二', '配送二', '资源三', '配送三', '资源四', '配送四',
    ]);
    expect(values.slice(20)).toEqual([
      '确认人九', '2026-12-28T10:00:00+08:00', '已确认',
      '已同意', '已关联出库 · 已装车', 'order-9', FIXED_TIME, '原因九',
    ]);
    expect(buildDailyNeedsCsvColumns(i18n.t.bind(i18n), 3)).toHaveLength(26);
  });

  it('添加一组可超出 3 组并追加第 4 组列；删除组保留顺序后保存 PUT 正确载荷', async () => {
    installServer({
      needs: [
        makeNeed('need-draft', {
          ship_no: 'SHIP-DRAFT',
          pallet_no: 'PALLET-DRAFT',
          applicant_name: '草稿申请人',
          assignments: [
            { resource_id: 'res-1', worker_id: 'worker-1', resource_name: '叉车A', worker_name: '张三' },
            { resource_id: 'res-2', worker_id: 'worker-2', resource_name: '叉车B', worker_name: '李四' },
            { resource_id: 'res-1', worker_id: 'worker-2', resource_name: '叉车A', worker_name: '李四' },
          ],
        }),
        ...defaultNeeds().slice(1),
      ],
    });
    renderPage();
    await waitForMasters();

    fireEvent.click(screen.getByTestId('daily-need-add-assignment-need-draft'));
    await screen.findByTestId('daily-needs-col-resource-4');
    expect(screen.getByTestId('daily-needs-col-worker-4')).toBeInTheDocument();
    changeValue(screen.getByTestId('daily-need-resource-need-draft-4'), 'res-2');
    changeValue(screen.getByTestId('daily-need-worker-need-draft-4'), 'worker-1');
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(1));
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')[0].body).toEqual({
      assignments: [
        { resource_id: 'res-1', worker_id: 'worker-1' },
        { resource_id: 'res-2', worker_id: 'worker-2' },
        { resource_id: 'res-1', worker_id: 'worker-2' },
        { resource_id: 'res-2', worker_id: 'worker-1' },
      ],
    });
    await waitFor(() => expect(screen.getByTestId('daily-need-resource-need-draft-2')).toHaveValue('res-2'));
    expect(screen.getByTestId('daily-need-resource-need-draft-2')).toHaveValue('res-2');
    expect(screen.getByTestId('daily-need-worker-need-draft-4')).toHaveValue('worker-1');

    fireEvent.click(screen.getByTestId('daily-need-remove-assignment-need-draft-3'));
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(2));
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')[1].body).toEqual({
      assignments: [
        { resource_id: 'res-1', worker_id: 'worker-1' },
        { resource_id: 'res-2', worker_id: 'worker-2' },
        { resource_id: 'res-2', worker_id: 'worker-1' },
      ],
    });
    await waitFor(() => expect(screen.getByTestId('daily-need-resource-need-draft-3')).toHaveValue('res-2'));
    expect(screen.getByTestId('daily-need-resource-need-draft-1')).toHaveValue('res-1');
    expect(screen.getByTestId('daily-need-worker-need-draft-3')).toHaveValue('worker-1');
  });

  it('英文界面：导入/补录/新表头使用英文文案', async () => {
    await changeLocale('en');
    installServer({ needs: defaultNeeds().slice(2) });
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.getByTestId('daily-needs-import')).toHaveTextContent('Import daily needs');
    expect(screen.getByTestId('daily-needs-new')).toHaveTextContent('Manual entry');
    expect(screen.getByTestId('daily-needs-col-ship_no')).toHaveTextContent('Project no.');
    expect(screen.getByTestId('daily-needs-col-arrival_status')).toHaveTextContent('Site status');
    expect(screen.getByTestId('daily-needs-col-resource-1')).toHaveTextContent('Delivery resource 1');
    expect(screen.getByTestId('daily-needs-col-actions')).toHaveTextContent('Actions');
  });
});

describe('F227 日需表行内编辑、保存与重新申请', () => {
  it('DRAFT 行内本地校验必填/长度/NUL 拦截不发请求，错误定位到单元格', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const inputs = rowInputs('need-draft');

    changeValue(inputs.applicant, ' 新申请人 ');
    changeValue(inputs.ship, '   ');
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    expect(screen.getByTestId('daily-need-field-error-need-draft-ship_no'))
      .toHaveTextContent('工程号为必填项');
    expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('工程号为必填项');
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();

    changeValue(inputs.ship, '工'.repeat(256));
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    expect(screen.getByTestId('daily-need-field-error-need-draft-ship_no'))
      .toHaveTextContent('工程号不能超过 255 个字符');
    expect(api.patch).not.toHaveBeenCalled();

    changeValue(inputs.ship, 'SHIP-DRAFT');
    changeValue(screen.getByTestId('daily-need-input-need-draft-contact_name'), 'bad\u0000name');
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    expect(screen.getByTestId('daily-need-field-error-need-draft-contact_name'))
      .toHaveTextContent('联系人不能包含空字符');
    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.getByTestId('daily-need-input-need-draft-applicant_name')).toHaveValue(' 新申请人 ');
  });

  it('DRAFT 保存只发有改动的内容字段，PUT 不发给未改的资源，成功后 GET 刷新；无改动本地提示', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const inputs = rowInputs('need-draft');

    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('没有需要保存的修改');
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();

    changeValue(inputs.applicant, '  新申请人  ');
    changeValue(inputs.department, '新部门');
    const listGetsBefore = callsTo('GET', '/daily-needs').length;
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(1));
    const patch = callsTo('PATCH', '/daily-needs/need-draft')[0];
    expect(patch.body).toEqual({ applicant_name: '新申请人', department: '新部门' });
    expect(patch.signal).toBeInstanceOf(AbortSignal);
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(0);
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listGetsBefore);
    });
    expect(screen.getByTestId('daily-needs-success')).toHaveTextContent('日需内容与资源安排已保存');
    expect(screen.getByTestId('daily-need-input-need-draft-applicant_name')).toHaveValue('新申请人');
    expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('草稿');
    expect(api.post).not.toHaveBeenCalled();
  });

  it('DRAFT 提交申请：先 PATCH 改动内容、再 PUT 改动资源、最后 POST submit；成功后 GET 刷新为 PENDING 只读', async () => {
    installServer();
    renderPage();
    await waitForMasters();

    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '新申请人');
    changeValue(screen.getByTestId('daily-need-worker-need-draft-1'), 'worker-2');
    const listGetsBefore = callsTo('GET', '/daily-needs').length;
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('待审批'));

    const idCalls = server.calls.filter((call) => call.pathname.includes('/daily-needs/need-draft'));
    expect(idCalls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      'PATCH /shipyard/prewarehouse/daily-needs/need-draft',
      'PUT /shipyard/prewarehouse/daily-needs/need-draft/assignments',
      'POST /shipyard/prewarehouse/daily-needs/need-draft/application/submit',
    ]);
    expect(idCalls[0].body).toEqual({ applicant_name: '新申请人' });
    expect(idCalls[1].body).toEqual({
      assignments: [{ resource_id: 'res-1', worker_id: 'worker-2' }],
    });
    expect(idCalls[2].body).toEqual({});
    expect(idCalls.every((call) => call.signal instanceof AbortSignal)).toBe(true);
    expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listGetsBefore);

    const stored = server.state.needs.find((item) => item.id === 'need-draft');
    expect(stored.application_status).toBe('PENDING');
    expect(stored.attempt_no).toBe(1);
    expect(stored.rejection_reason).toBeNull();
    expect(screen.queryByTestId('daily-need-input-need-draft-ship_no')).toBeNull();
    expect(screen.queryByTestId('daily-need-save-need-draft')).toBeNull();
    expect(screen.getByTestId('daily-need-cell-need-draft-resource-1')).toHaveTextContent('叉车A');
    expect(screen.getByTestId('daily-need-cell-need-draft-worker-1')).toHaveTextContent('李四');
    expect(screen.getByTestId('daily-need-cell-need-draft-status')).toHaveTextContent('待审批');
    expect(screen.getByTestId('daily-needs-success')).toHaveTextContent('申请已提交');
  });

  it('REJECTED 行重新申请同一个 need：PATCH/PUT/POST，attempt+1，旧驳回清空、不新增行，保留输入到成功', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const needsBefore = server.state.needs.length;

    changeValue(screen.getByTestId('daily-need-input-need-rejected-pallet_name'), '新托盘名称');
    changeValue(screen.getByTestId('daily-need-worker-need-rejected-1'), 'worker-1');
    expect(screen.getByTestId('daily-need-submit-need-rejected')).toHaveTextContent('重新申请');
    fireEvent.click(screen.getByTestId('daily-need-submit-need-rejected'));
    await waitFor(() => expect(screen.getByTestId('daily-need-row-need-rejected')).toHaveTextContent('待审批'));

    const idCalls = server.calls.filter((call) => call.pathname.includes('/daily-needs/need-rejected'));
    expect(idCalls.map((call) => call.method)).toEqual(['PATCH', 'PUT', 'POST']);
    expect(idCalls[0].url.pathname).toContain('/daily-needs/need-rejected');
    expect(idCalls[0].body).toEqual({ pallet_name: '新托盘名称' });
    expect(idCalls[1].body).toEqual({
      assignments: [{ resource_id: 'res-2', worker_id: 'worker-1' }],
    });
    expect(idCalls[2].url.pathname).toContain('/daily-needs/need-rejected/application/submit');
    expect(server.state.needs).toHaveLength(needsBefore);
    const stored = server.state.needs.find((item) => item.id === 'need-rejected');
    expect(stored.application_status).toBe('PENDING');
    expect(stored.attempt_no).toBe(2);
    expect(stored.rejection_reason).toBeNull();
    expect(screen.queryByTestId('daily-need-input-need-rejected-ship_no')).toBeNull();
    expect(screen.getByTestId('daily-needs-success')).toHaveTextContent('已重新提交同一日需申请');
  });

  it('仅改资源时保存只 PUT；取消修改恢复服务端值；切筛选/刷新/切仓丢弃未保存草稿不串行', async () => {
    installServer({
      needs: defaultNeeds().concat([
        makeNeed('need-wh2', { warehouse_id: 2, ship_no: 'SHIP-WH2', applicant_name: '乙仓申请人' }),
      ]),
    });
    const view = renderPage();
    await waitForMasters();

    changeValue(screen.getByTestId('daily-need-worker-need-draft-1'), 'worker-2');
    expect(screen.getByTestId('daily-need-cancel-need-draft')).toBeEnabled();
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(1));
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(0);
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
    expect(server.state.needs.find((item) => item.id === 'need-draft').application_status).toBe('DRAFT');
    expect(screen.getByTestId('daily-needs-success')).toHaveTextContent('日需内容与资源安排已保存');
    await waitFor(() => expect(screen.getByTestId('daily-need-input-need-draft-applicant_name'))
      .toHaveValue('草稿申请人'));

    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '未保存的申请人');
    fireEvent.click(screen.getByTestId('daily-need-cancel-need-draft'));
    expect(screen.getByTestId('daily-need-input-need-draft-applicant_name')).toHaveValue('草稿申请人');
    expect(screen.getByTestId('daily-need-cancel-need-draft')).toBeDisabled();

    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '另一份未保存草稿');
    fireEvent.click(screen.getByTestId('daily-needs-refresh'));
    await waitFor(() => expect(screen.getByTestId('daily-need-input-need-draft-applicant_name'))
      .toHaveValue('草稿申请人'));

    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '切筛选前未保存');
    changeValue(screen.getByTestId('daily-needs-filter-ship-no'), 'SHIP-PENDING');
    fireEvent.click(screen.getByTestId('daily-needs-filter-submit'));
    await waitFor(() => expect(screen.queryByTestId('daily-need-row-need-draft')).toBeNull());
    changeValue(screen.getByTestId('daily-needs-filter-ship-no'), 'SHIP-DRAFT');
    fireEvent.click(screen.getByTestId('daily-needs-filter-submit'));
    await waitFor(() => expect(screen.getByTestId('daily-need-input-need-draft-applicant_name'))
      .toHaveValue('草稿申请人'));

    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '切仓前未保存');
    runtime.warehouseId = 2;
    runtime.warehouse = { warehouse_id: 2, warehouse_name: '乙仓' };
    runtime.warehouses = [
      { warehouse_id: 1, warehouse_name: '甲仓' },
      { warehouse_id: 2, warehouse_name: '乙仓' },
    ];
    view.rerender(pageTree());
    await waitFor(() => expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.get('warehouse_id')).toBe('2'));
    await screen.findByTestId('daily-need-row-need-wh2');
    expect(screen.getByTestId('daily-need-input-need-wh2-applicant_name')).toHaveValue('乙仓申请人');
    expect(screen.getByTestId('daily-need-input-need-wh2-applicant_name')).not.toHaveValue('切仓前未保存');
  });

  it('最终提交失败保留输入与提示：409 APPLICATION_LOCKED 刷新为只读并保留提示', async () => {
    installServer();
    renderPage();
    await waitForMasters();

    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '并发前修改');
    const stored = server.state.needs.find((item) => item.id === 'need-draft');
    stored.application_status = 'PENDING';
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('申请已锁定'));
    await waitFor(() => expect(screen.queryByTestId('daily-need-input-need-draft-ship_no')).toBeNull());
    expect(screen.getByTestId('daily-need-cell-need-draft-status')).toHaveTextContent('待审批');
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).toHaveTextContent('已刷新列表为只读状态');
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).not.toHaveTextContent('SECRET');
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
  });

  it('提交返回 409 ASSIGNMENTS_REQUIRED 行内提示并保留输入/资源选择，不自动重试', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    changeValue(screen.getByTestId('daily-need-input-need-draft-applicant_name'), '待保留申请人');
    server.fault('POST', `${DAILY}/need-draft/application/submit`, {
      status: 409,
      payload: { error: 'SECRET_BACKEND_ERROR', reason: 'ASSIGNMENTS_REQUIRED' },
    });
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('请先选择至少一组配送资源和配送员后再提交申请'));
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(1);
    expect(screen.getByTestId('daily-need-input-need-draft-applicant_name')).toHaveValue('待保留申请人');
    expect(screen.getByTestId('daily-need-worker-need-draft-1')).toHaveValue('worker-1');
    expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('草稿');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(1);
  });

  it('422 定位到行内字段、5xx/网络本地提示并保留输入；不自动重发，手动重试成功', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const inputs = rowInputs('need-draft');
    changeValue(inputs.applicant, '保留的申请人');

    server.fault('PATCH', `${DAILY}/need-draft`, {
      status: 422,
      payload: { error: 'SECRET_BACKEND_ERROR', field: 'ship_no', message: 'SECRET_BACKEND_ERROR' },
    });
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-need-field-error-need-draft-ship_no'))
      .toHaveTextContent('工程号未通过校验，请检查后重试。'));
    expect(screen.getByTestId('daily-need-field-error-need-draft-ship_no')).not.toHaveTextContent('SECRET');
    expect(inputs.applicant).toHaveValue('保留的申请人');

    server.fault('PATCH', `${DAILY}/need-draft`, { status: 503 });
    changeValue(inputs.department, '保留的部门');
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('操作失败，请稍后重试。'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).not.toHaveTextContent('SECRET');
    expect(inputs.applicant).toHaveValue('保留的申请人');
    expect(screen.getByTestId('daily-need-input-need-draft-department')).toHaveValue('保留的部门');
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(2);

    server.fault('PATCH', `${DAILY}/need-draft`, { network: true });
    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('网络连接失败，请检查网络后重试。'));
    expect(screen.getByTestId('daily-need-input-need-draft-department')).toHaveValue('保留的部门');
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(3);

    fireEvent.click(screen.getByTestId('daily-need-save-need-draft'));
    await waitFor(() => expect(screen.getByTestId('daily-needs-success'))
      .toHaveTextContent('日需内容与资源安排已保存'));
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(4);
    expect(callsTo('PATCH', '/daily-needs/need-draft').at(-1).body).toEqual({
      applicant_name: '保留的申请人',
      department: '保留的部门',
    });
  });

  it('提交中禁用该行并防双击：两次点击只发一次 POST，成功后才刷新列表', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const gate = deferred();
    const original = server.handle;
    let submitStarted = 0;
    server.handle = async (method, path, body, options) => {
      if (method === 'POST' && path.endsWith('/daily-needs/need-draft/application/submit')) {
        submitStarted += 1;
        await gate.promise;
      }
      return original(method, path, body, options);
    };
    const listGetsBefore = callsTo('GET', '/daily-needs').length;
    const submit = screen.getByTestId('daily-need-submit-need-draft');
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(submitStarted).toBe(1));
    expect(screen.getByTestId('daily-need-submit-need-draft')).toBeDisabled();
    expect(screen.getByTestId('daily-need-submit-need-draft')).toHaveTextContent('提交中');
    expect(screen.getByTestId('daily-need-save-need-draft')).toBeDisabled();
    expect(screen.getByTestId('daily-need-input-need-draft-ship_no')).toBeDisabled();

    await act(async () => {
      gate.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('待审批'));
    const submitCalls = server.calls.filter((call) => (
      call.method === 'POST' && call.pathname.endsWith('/daily-needs/need-draft/application/submit')
    ));
    expect(submitCalls).toHaveLength(1);
    expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listGetsBefore);
  });

  it('本地资源校验：空/不完整/重复/停用不可用均阻止保存或提交并提示，不发请求', async () => {
    installServer();
    renderPage();
    await waitForMasters();

    fireEvent.click(screen.getByTestId('daily-need-remove-assignment-need-draft-1'));
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).toHaveTextContent('请先选择至少一组');
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('daily-need-cancel-need-draft'));
    changeValue(screen.getByTestId('daily-need-resource-need-draft-2'), 'res-2');
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).toHaveTextContent('请为每一组选择配送资源和配送员');
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);

    changeValue(screen.getByTestId('daily-need-resource-need-draft-2'), 'res-1');
    changeValue(screen.getByTestId('daily-need-worker-need-draft-2'), 'worker-1');
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).toHaveTextContent('存在重复的配送资源与配送员组合');
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(0);
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(0);
  });

  it('导入的历史资源已停用时本地不可用校验阻止提交', async () => {
    installServer();
    server.state.resources = [makeMaster('res-2', '叉车B')];
    server.state.needs.find((item) => item.id === 'need-draft').assignments = [
      { resource_id: 'res-gone', worker_id: 'worker-1', resource_name: '已停用叉车', worker_name: '张三' },
    ];
    renderPage();
    await waitForMasters();
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft')).toHaveTextContent('已停用、已删除或不可用');
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(0);
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(0);
  });

  it('基础资料加载失败禁止提交并可重试；无可用资料时禁用提交并本地提示', async () => {
    installServer();
    server.fault('GET', RESOURCES, { status: 500 });
    renderPage();
    await screen.findByTestId('daily-need-row-need-draft');
    const mastersError = await screen.findByTestId('daily-needs-masters-error');
    expect(mastersError).toHaveTextContent('配送资源与配送员加载失败');
    expect(screen.getByTestId('daily-need-submit-need-draft')).toBeDisabled();
    expect(screen.getByTestId('daily-need-worker-need-draft-1')).toBeDisabled();
    expect(screen.getByTestId('daily-need-resource-need-draft-1')).toBeDisabled();

    fireEvent.click(screen.getByTestId('daily-needs-masters-retry'));
    await waitFor(() => expect(screen.queryByTestId('daily-needs-masters-error')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('daily-need-submit-need-draft')).toBeEnabled());

    cleanup();
    installServer({ resources: [] });
    renderPage();
    await screen.findByTestId('daily-needs-no-options');
    expect(screen.getByTestId('daily-needs-no-options')).toHaveTextContent('没有可选的启用配送资源和配送员');
    expect(screen.getByTestId('daily-need-submit-need-draft')).toBeDisabled();
  });
});

describe('F227 日需表现场 5 列任何状态行内维护', () => {
  it('DRAFT 只改现场列并保存：仅 PATCH site-status，不改申请状态/内容/资源，不触发提交，刷新后显示新值', async () => {
    installServer();
    renderPage();
    await waitForMasters();
    const before = clone(server.state.needs.find((item) => item.id === 'need-draft'));

    changeValue(screen.getByTestId('daily-need-site-input-need-draft-arrival_status'), ' 前置仓 ');
    changeValue(screen.getByTestId('daily-need-site-input-need-draft-confirmed_by'), '现场确认人');
    fireEvent.click(screen.getByTestId('daily-need-site-save-need-draft'));
    await waitFor(() => expect(callsTo('PATCH', '/daily-needs/need-draft/site-status')).toHaveLength(1));
    const patch = callsTo('PATCH', '/daily-needs/need-draft/site-status')[0];
    expect(patch.body).toEqual({ arrival_status: '前置仓', confirmed_by: '现场确认人' });
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(0);
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(0);
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
    const after = server.state.needs.find((item) => item.id === 'need-draft');
    expect(after.application_status).toBe(before.application_status);
    expect(after.attempt_no).toBe(before.attempt_no);
    expect(after.ship_no).toBe(before.ship_no);
    expect(after.assignments).toEqual(before.assignments);
    await waitFor(() => expect(screen.getByTestId('daily-need-site-input-need-draft-arrival_status'))
      .toHaveValue('前置仓'));
    expect(screen.getByTestId('daily-needs-success')).toHaveTextContent('现场状态已保存，已刷新列表');
  });

  it('PENDING 行现场 5 列可编辑并保存：校验无效完成时间、只发改动字段、不改审批/资源状态', async () => {
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    const fields = ['work_order_status', 'arrival_status', 'confirmation_status', 'confirmed_by', 'completed_at'];
    for (const field of fields) {
      expect(screen.getByTestId(`daily-need-site-input-need-pending-${field}`)).toBeInTheDocument();
    }
    const before = clone(server.state.needs.find((item) => item.id === 'need-pending'));

    changeValue(screen.getByTestId('daily-need-site-input-need-pending-completed_at'), '2026-12-28 12:30');
    fireEvent.click(screen.getByTestId('daily-need-site-save-need-pending'));
    expect(screen.getByTestId('daily-need-field-error-need-pending-completed_at'))
      .toHaveTextContent('带时区的 ISO-8601');
    expect(api.patch).not.toHaveBeenCalled();

    changeValue(screen.getByTestId('daily-need-site-input-need-pending-completed_at'), '2026-12-28T12:30:00+08:00');
    changeValue(screen.getByTestId('daily-need-site-input-need-pending-arrival_status'), '已到货');
    changeValue(screen.getByTestId('daily-need-site-input-need-pending-confirmed_by'), '');
    fireEvent.click(screen.getByTestId('daily-need-site-save-need-pending'));
    await waitFor(() => expect(callsTo('PATCH', '/daily-needs/need-pending/site-status')).toHaveLength(1));
    expect(callsTo('PATCH', '/daily-needs/need-pending/site-status')[0].body).toEqual({
      completed_at: '2026-12-28T12:30:00+08:00',
      arrival_status: '已到货',
    });
    expect(callsTo('PATCH', '/daily-needs/need-pending')).toHaveLength(0);
    expect(callsTo('PUT', '/daily-needs/need-pending/assignments')).toHaveLength(0);
    expect(callsTo('POST', '/daily-needs/need-pending/application/submit')).toHaveLength(0);
    const after = server.state.needs.find((item) => item.id === 'need-pending');
    expect(after.application_status).toBe('PENDING');
    expect(after.attempt_no).toBe(before.attempt_no);
    expect(after.decided_by).toBe(before.decided_by);
    expect(after.assignments).toEqual(before.assignments);
    await waitFor(() => expect(screen.getByTestId('daily-need-site-input-need-pending-arrival_status'))
      .toHaveValue('已到货'));
    expect(screen.getByTestId('daily-need-site-input-need-pending-confirmed_by')).toHaveValue('');
  });

  it('APPROVED 行现场可改且保存失败保留输入；提交前未保存现场本地拦截', async () => {
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    changeValue(screen.getByTestId('daily-need-site-input-need-approved-confirmation_status'), '已确认');
    server.fault('PATCH', `${DAILY}/need-approved/site-status`, { status: 500 });
    fireEvent.click(screen.getByTestId('daily-need-site-save-need-approved'));
    await waitFor(() => expect(screen.getByTestId('daily-need-inline-error-need-approved'))
      .toHaveTextContent('操作失败，请稍后重试。'));
    expect(screen.getByTestId('daily-need-inline-error-need-approved')).not.toHaveTextContent('SECRET');
    expect(screen.getByTestId('daily-need-site-input-need-approved-confirmation_status')).toHaveValue('已确认');
    expect(callsTo('PATCH', '/daily-needs/need-approved/site-status')).toHaveLength(1);
    fireEvent.click(screen.getByTestId('daily-need-site-save-need-approved'));
    await waitFor(() => expect(screen.getByTestId('daily-needs-success'))
      .toHaveTextContent('现场状态已保存，已刷新列表'));
    await waitFor(() => expect(screen.getByTestId('daily-need-site-input-need-approved-confirmation_status'))
      .toHaveValue('已确认'));

    await waitForMasters();
    changeValue(screen.getByTestId('daily-need-site-input-need-draft-arrival_status'), '前置仓');
    fireEvent.click(screen.getByTestId('daily-need-submit-need-draft'));
    expect(screen.getByTestId('daily-need-inline-error-need-draft'))
      .toHaveTextContent('现场列有未保存的修改');
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(0);
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(0);
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(0);
  });
});

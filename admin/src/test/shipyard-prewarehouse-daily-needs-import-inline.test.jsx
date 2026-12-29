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
import fs from 'node:fs';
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

import { changeLocale } from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseDailyNeeds from '../pages/ShipyardPrewarehouseDailyNeeds.jsx';
import {
  DAILY_CONTENT_FIELDS,
  DAILY_SITE_FIELDS,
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
    const statuses = url.searchParams.getAll('application_status').filter(Boolean);
    const shipNos = url.searchParams.getAll('ship_no').filter(Boolean);
    const palletNos = url.searchParams.getAll('pallet_no').filter(Boolean);
    const keyword = (url.searchParams.get('q') || '').toLowerCase();
    let items = state.needs.filter((item) => item.warehouse_id === warehouseId);
    if (statuses.length > 0) items = items.filter((item) => statuses.includes(item.application_status));
    if (shipNos.length > 0) items = items.filter((item) => shipNos.includes(item.ship_no));
    if (palletNos.length > 0) items = items.filter((item) => palletNos.includes(item.pallet_no));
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
    if (method === 'GET' && suffix === '/daily-needs/filter-options') {
      const warehouseId = Number(url.searchParams.get('warehouse_id'));
      const items = state.needs.filter((item) => item.warehouse_id === warehouseId);
      const sorted = (values) => Array.from(new Set(values.map((value) => String(value ?? '').trim()).filter(Boolean)))
        .sort((a, b) => a.localeCompare(b));
      return jsonResponse({
        warehouse_id: warehouseId,
        application_status: ['DRAFT', 'PENDING', 'APPROVED', 'REJECTED'],
        ship_no: sorted(items.map((item) => item.ship_no)),
        pallet_no: sorted(items.map((item) => item.pallet_no)),
      });
    }
    if (method === 'GET' && suffix === '/delivery-resources') return listMasters('resources', url);
    if (method === 'GET' && suffix === '/delivery-workers') return listMasters('workers', url);

    const needMatch = /^\/daily-needs\/([^/]+)(?:\/(.+))?$/.exec(suffix);
    if (!needMatch) throw new Error(`Unexpected API request: ${method} ${pathname}`);
    const id = decodeURIComponent(needMatch[1]);
    const action = needMatch[2] || '';
    const need = state.needs.find((item) => item.id === id);
    if (!need) return jsonResponse({ error: 'SECRET_BACKEND_ERROR' }, 404);

    if (method === 'GET' && !action) return jsonResponse(clone(need));
    if (method === 'GET' && action === 'history') {
      return jsonResponse({ items: [], total: 0 });
    }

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
    await waitFor(() => expect(screen.getByTestId(`daily-need-row-${focusId}`)).toBeInTheDocument());
  }
}

function toggleDailyFilter(field, value) {
  if (!screen.queryByTestId(`daily-needs-filter-${field}-menu`)) {
    fireEvent.click(screen.getByTestId(`daily-needs-filter-${field}-button`));
  }
  fireEvent.click(screen.getByTestId(`daily-needs-filter-${field}-option-${value}`));
}

async function waitForFilterOptions(field = 'status') {
  await waitFor(() => expect(screen.getByTestId(`daily-needs-filter-${field}-button`)).not.toBeDisabled());
}

function asViewer() {
  runtime.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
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

describe('F231 日需表精简主表、导入与经典列筛选', () => {
  it('导入是主入口且仅写角色可见；手工补录为次按钮；VIEWER 无写入口', async () => {
    asViewer();
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.queryByTestId('daily-needs-import')).toBeNull();
    expect(screen.queryByTestId('daily-needs-import-file')).toBeNull();
    expect(screen.queryByTestId('daily-needs-new')).toBeNull();
    expect(screen.queryAllByTestId(/^daily-need-edit-/)).toHaveLength(0);
    expect(screen.getByTestId('daily-need-view-need-draft')).toBeInTheDocument();

    cleanup();
    runtime.user = { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] };
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.getByTestId('daily-needs-import')).toHaveTextContent('导入日需表');
    expect(screen.getByTestId('daily-needs-import').className).toContain('btn-primary');
    expect(screen.getByTestId('daily-needs-new')).toHaveTextContent('手工补录');
    expect(screen.getByTestId('daily-needs-new').className).toContain('btn-sm');
    expect(screen.getAllByTestId(/^daily-need-edit-/).length).toBeGreaterThan(0);
  });

  it('导入 xlsx 上传 multipart 并保留当前列筛选；筛选排除时明确空态并可清除；命中筛选非空', async () => {
    installServer();
    renderPage();
    await waitForTable();
    await waitForFilterOptions();
    toggleDailyFilter('status', 'APPROVED');
    await waitFor(() => expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.getAll('application_status'))
      .toEqual(['APPROVED']));
    toggleDailyFilter('ship-no', 'SHIP-DRAFT');
    await waitFor(() => expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.getAll('ship_no'))
      .toEqual(['SHIP-DRAFT']));
    await screen.findByTestId('daily-needs-empty-filtered');
    expect(screen.getByTestId('daily-needs-empty-filter-summary')).toHaveTextContent('已同意');
    expect(screen.getByTestId('daily-needs-empty-filter-summary')).toHaveTextContent('SHIP-DRAFT');

    const listBefore = callsTo('GET', '/daily-needs').length;
    const deferredImport = deferred();
    server.setImportHandler(() => {
      server.state.needs.push(makeNeed('need-imported', {
        ship_no: 'SHIP-IMPORTED',
        pallet_no: 'PALLET-IMPORTED',
        applicant_name: '导入申请人',
      }));
      return deferredImport.promise;
    });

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
        created: 1,
        warnings: [
          { sheet: '管电', row: 12, field: 'arrival_status', code: 'unmatched', message: '需人工确认现场状态' },
        ],
      })));
      await Promise.resolve();
    });

    const result = await screen.findByTestId('daily-needs-import-result');
    expect(result).toHaveTextContent('导入结果');
    expect(screen.getByTestId('daily-needs-import-count-created')).toHaveTextContent('新增：1');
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

    await waitFor(() => expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listBefore));
    await waitFor(() => {
      const params = callsTo('GET', '/daily-needs').at(-1).url.searchParams;
      expect(params.getAll('application_status')).toEqual(['APPROVED']);
      expect(params.getAll('ship_no')).toEqual(['SHIP-DRAFT']);
    });
    await screen.findByTestId('daily-needs-empty-filtered');
    expect(screen.getByTestId('daily-needs-empty-filter-summary')).toHaveTextContent('已同意');
    expect(screen.getByTestId('daily-needs-empty-filter-summary')).toHaveTextContent('SHIP-DRAFT');
    expect(screen.getByTestId('daily-needs-import-result')).toBeInTheDocument();
    expect(screen.queryByTestId('daily-need-row-need-imported')).toBeNull();

    fireEvent.click(screen.getByTestId('daily-needs-empty-clear-filters'));
    await screen.findByTestId('daily-need-row-need-imported');
    expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.has('application_status')).toBe(false);
    expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.has('ship_no')).toBe(false);
    await waitForFilterOptions();
    toggleDailyFilter('status', 'DRAFT');
    await waitFor(() => expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.getAll('application_status'))
      .toEqual(['DRAFT']));
    await waitFor(() => expect(screen.getByTestId('daily-need-row-need-imported')).toBeInTheDocument());
    expect(screen.getByTestId('daily-need-row-need-draft')).toBeInTheDocument();
    expect(screen.queryByTestId('daily-need-row-need-approved')).toBeNull();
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
    await waitForTable();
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
    await waitForTable();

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
    await waitForTable();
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
      expect(callsTo('GET', '/daily-needs').at(-1).url.searchParams.get('warehouse_id')).toBe('2');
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
    await waitForTable();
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
    await waitForTable();
    selectFile();
    await waitFor(() => expect(screen.getByTestId('daily-needs-import-error'))
      .toHaveTextContent('操作失败，请稍后重试。'));
    expect(screen.queryByTestId('daily-needs-import-result')).toBeNull();
  });

  it('主表精简 8 列、无行内编辑/关键词主筛选；样式无横向滚动；按钮按状态与权限显示', async () => {
    installServer();
    renderPage();
    await waitForTable();
    await waitForFilterOptions();
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers).toEqual([
      '工程号', '分段号', '托盘号', '申请人', '需求时间', '现场状态', '申请状态', '操作',
    ]);
    expect(headers).not.toContain('配送资源1');
    expect(headers).not.toContain('驳回原因');
    expect(headers).not.toContain('手机号');
    expect(screen.queryByTestId('daily-need-input-need-draft-ship_no')).toBeNull();
    expect(screen.queryByTestId('daily-need-site-input-need-draft-arrival_status')).toBeNull();
    expect(screen.queryByTestId('daily-need-save-need-draft')).toBeNull();
    expect(screen.queryByTestId('daily-need-submit-need-draft')).toBeNull();
    expect(screen.queryByLabelText('关键词')).toBeNull();
    expect(screen.queryByTestId('daily-needs-filter-q')).toBeNull();
    expect(screen.queryByTestId('daily-needs-filter-submit')).toBeNull();
    expect(screen.getByTestId('daily-need-view-need-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('daily-need-edit-need-pending')).toBeNull();
    expect(screen.queryByTestId('daily-need-edit-need-approved')).toBeNull();
    expect(screen.getByTestId('daily-need-edit-need-draft')).toHaveTextContent('编辑/申请');
    expect(screen.getByTestId('daily-need-edit-need-rejected')).toHaveTextContent('重新申请');

    const css = fs.readFileSync('src/App.css', 'utf8');
    expect(css).toMatch(/\.daily-needs-page \.daily-needs-table-wrap\s*\{[^}]*overflow-x:\s*visible/s);
    expect(css).toMatch(/\.daily-needs-page table\.daily-needs-main-table\s*\{[^}]*table-layout:\s*fixed/s);
    expect(css).toMatch(/\.daily-needs-page table\.daily-needs-main-table\s*\{[^}]*min-width:\s*0/s);
    expect(css).toMatch(/\.daily-needs-main-table th:nth-child\(8\)\s*\{ width: 19%; \}/);

    fireEvent.click(screen.getByTestId('daily-need-edit-need-draft'));
    await screen.findByTestId('content-form');
    expect(screen.getByTestId('daily-need-detail')).toBeInTheDocument();
  });

  it('浮窗内编辑内容、资源、现场状态并提交申请；提交后列表与详情锁定', async () => {
    installServer();
    renderPage();
    await waitForTable();
    await waitForFilterOptions();
    fireEvent.click(screen.getByTestId('daily-need-edit-need-draft'));
    await screen.findByTestId('content-form');
    changeValue(document.getElementById('daily-need-content-applicant_name'), '浮窗申请人');
    fireEvent.click(screen.getByTestId('content-save'));
    await waitFor(() => expect(screen.getByTestId('detail-success')).toHaveTextContent('日需内容已保存'));
    expect(screen.getByTestId('detail-content')).toHaveTextContent('浮窗申请人');
    expect(callsTo('PATCH', '/daily-needs/need-draft')).toHaveLength(1);
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());
    fireEvent.click(screen.getByTestId('assignments-add'));
    changeValue(screen.getByLabelText('配送资源 2'), 'res-2');
    changeValue(screen.getByLabelText('配送员 2'), 'worker-2');
    fireEvent.click(screen.getByTestId('assignments-save'));
    await waitFor(() => expect(screen.getByTestId('detail-success')).toHaveTextContent('资源安排已保存'));
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(1);
    changeValue(document.getElementById('daily-need-site-arrival_status'), '已到货');
    fireEvent.click(screen.getByTestId('site-status-save'));
    await waitFor(() => expect(screen.getByTestId('detail-success')).toHaveTextContent('现场状态已保存'));
    expect(callsTo('PATCH', '/daily-needs/need-draft/site-status').at(-1).body).toEqual({
      work_order_status: '未开工',
      arrival_status: '已到货',
      confirmed_by: null,
      completed_at: null,
      confirmation_status: '未确认',
    });
    fireEvent.click(screen.getByTestId('submit-application'));
    await waitFor(() => expect(screen.getByTestId('detail-status')).toHaveTextContent('待审批'));
    expect(callsTo('POST', '/daily-needs/need-draft/application/submit')).toHaveLength(1);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('待审批'));
    expect(screen.queryByTestId('daily-need-edit-need-draft')).toBeNull();
    expect(server.state.needs.find((need) => need.id === 'need-draft').attempt_no).toBe(1);
  });

  it('REJECTED 行重新申请：浮窗保留旧驳回原因，编辑后重新提交同一 need，attempt+1', async () => {
    installServer();
    renderPage();
    await waitForTable();
    fireEvent.click(screen.getByTestId('daily-need-edit-need-rejected'));
    await screen.findByTestId('content-form');
    await waitFor(() => expect(screen.getByTestId('detail-status')).toHaveTextContent('已驳回'));
    expect(screen.getByTestId('detail-rejection-reason')).toHaveTextContent('数量不符');
    changeValue(document.getElementById('daily-need-content-applicant_name'), '修订申请人');
    fireEvent.click(screen.getByTestId('content-save'));
    await waitFor(() => expect(screen.getByTestId('detail-success')).toHaveTextContent('日需内容已保存'));
    await waitFor(() => expect(screen.getByTestId('submit-application')).toBeEnabled());
    fireEvent.click(screen.getByTestId('submit-application'));
    await waitFor(() => expect(screen.getByTestId('detail-status')).toHaveTextContent('待审批'));
    expect(callsTo('POST', '/daily-needs/need-rejected/application/submit')).toHaveLength(1);
    expect(server.state.needs.filter((need) => need.id === 'need-rejected')).toHaveLength(1);
    expect(server.state.needs.find((need) => need.id === 'need-rejected').attempt_no).toBe(2);
    expect(screen.queryByTestId('detail-rejection-reason')).toBeNull();
  });

  it('英文界面：精简主表、列筛选、导入/手工补录文案', async () => {
    await changeLocale('en');
    installServer();
    renderPage();
    await waitForTable();
    await waitForFilterOptions();
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers).toEqual([
      'Project no.', 'Section no.', 'Pallet no.', 'Applicant', 'Requested time', 'Site status',
      'Application status', 'Actions',
    ]);
    expect(screen.getByTestId('daily-needs-import')).toHaveTextContent('Import daily needs');
    expect(screen.getByTestId('daily-needs-new')).toHaveTextContent('Manual entry');
    expect(screen.getByTestId('daily-needs-filter-status-button')).toHaveTextContent('Application status');
    expect(screen.getByTestId('daily-needs-filter-ship-no-button')).toHaveTextContent('Project no.');
    expect(screen.getByTestId('daily-needs-filter-pallet-no-button')).toHaveTextContent('Pallet no.');
    expect(screen.getByTestId('daily-needs-filter-clear')).toHaveTextContent('Clear filters');
    expect(screen.queryByTestId('daily-needs-filter-q')).toBeNull();
  });
});

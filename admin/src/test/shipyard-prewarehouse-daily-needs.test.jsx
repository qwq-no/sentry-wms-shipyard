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
  errorCodeFromStatus,
} from '../utils/shipyardDailyNeeds.js';

const PAGE = '/shipyard-prewarehouse/daily-needs';
const PRE = '/shipyard/prewarehouse';
const DAILY = `${PRE}/daily-needs`;
const RESOURCES = `${PRE}/delivery-resources`;
const WORKERS = `${PRE}/delivery-workers`;
const EDITABLE = ['DRAFT', 'REJECTED'];
const CONTENT_FIELD_SET = new Set(DAILY_CONTENT_FIELDS);
const SITE_FIELD_SET = new Set(DAILY_SITE_FIELDS);
const FIXED_TIME = '2026-12-28T08:00:00+08:00';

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

function makeResource(id, name, isActive = true, extra = {}) {
  return {
    id,
    warehouse_id: 1,
    name,
    remark: isActive ? null : '已停用资料',
    is_active: isActive,
    created_at: FIXED_TIME,
    updated_at: FIXED_TIME,
    ...extra,
  };
}

function makeWorker(id, name, isActive = true, extra = {}) {
  return makeResource(id, name, isActive, extra);
}

function defaultResources() {
  return [
    makeResource('res-1', '叉车A'),
    makeResource('res-2', '叉车B', true, { remark: '备用' }),
    makeResource('res-off', '停用叉车', false),
  ];
}

function defaultWorkers() {
  return [
    makeWorker('worker-1', '张三'),
    makeWorker('worker-2', '李四'),
    makeWorker('worker-off', '停用王五', false),
  ];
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
    makeNeed('need-pending', {
      ship_no: 'SHIP-PENDING',
      pallet_no: 'PALLET-PENDING',
      applicant_name: '待审批申请人',
      application_status: 'PENDING',
      attempt_no: 1,
      assignments: [
        { resource_id: 'res-2', worker_id: 'worker-2', resource_name: '叉车B', worker_name: '李四' },
      ],
    }),
    makeNeed('need-approved', {
      ship_no: 'SHIP-APPROVED',
      pallet_no: 'PALLET-APPROVED',
      applicant_name: '已批申请人',
      application_status: 'APPROVED',
      attempt_no: 1,
      assignments: [
        { resource_id: 'res-1', worker_id: 'worker-2', resource_name: '叉车A', worker_name: '李四' },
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
        { resource_id: 'res-2', worker_id: 'worker-1', resource_name: '叉车B', worker_name: '张三' },
      ],
    }),
  ];
}

function createServer(config = {}) {
  const state = {
    resources: clone(config.resources ?? defaultResources()),
    workers: clone(config.workers ?? defaultWorkers()),
    needs: clone(config.needs ?? defaultNeeds()),
    history: clone(config.history ?? {}),
  };
  const calls = [];
  const faults = [];
  let sequence = 0;
  let historySequence = 0;
  let minute = 0;

  function stamp() {
    minute += 1;
    return new Date(Date.parse('2026-12-28T02:00:00.000Z') + minute * 60000).toISOString();
  }

  function actorName() {
    return runtime.user?.username || runtime.user?.role || '测试用户';
  }

  function pushHistory(needId, type, fromStatus, toStatus, changes, at = stamp()) {
    historySequence += 1;
    if (!state.history[needId]) state.history[needId] = [];
    state.history[needId].push({
      id: `hist-${historySequence}`,
      type,
      actor_id: 7,
      actor_name: actorName(),
      at,
      from_status: fromStatus,
      to_status: toStatus,
      changes: clone(changes),
    });
  }

  function findNeed(id) {
    return state.needs.find((item) => item.id === id) || null;
  }

  function needDetail(need) {
    return clone(need);
  }

  function contentChanges(before, after) {
    const changes = {};
    for (const field of DAILY_CONTENT_FIELDS) {
      const from = before ? before[field] ?? null : null;
      const to = after[field] ?? null;
      if (!before || from !== to) changes[field] = { from, to };
    }
    return changes;
  }

  function namesFor(kind, id) {
    const collection = kind === 'resource' ? state.resources : state.workers;
    return collection.find((item) => item.id === id) || null;
  }

  function errorResponse(status) {
    return jsonResponse({ error: 'SECRET_BACKEND_ERROR', message: 'SECRET_BACKEND_ERROR' }, status);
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
      items = items.filter((item) => DAILY_CONTENT_FIELDS.some((field) => (
        String(item[field] ?? '').toLowerCase().includes(keyword)
      )));
    }
    const total = items.length;
    const limit = Number(url.searchParams.get('limit') || 50);
    const offset = Number(url.searchParams.get('offset') || 0);
    return jsonResponse({ items: clone(items.slice(offset, offset + limit)), total });
  }

  function listMasters(kind, url) {
    const warehouseId = Number(url.searchParams.get('warehouse_id'));
    const includeInactive = url.searchParams.get('include_inactive') === '1';
    const key = kind === 'delivery-resources' ? 'resources' : 'workers';
    const items = state[key].filter((item) => (
      item.warehouse_id === warehouseId && (includeInactive || item.is_active)
    ));
    return jsonResponse({ items: clone(items), total: items.length });
  }

  function updateNeed(need, changes) {
    const at = stamp();
    Object.assign(need, changes, {
      version: Number(need.version || 0) + 1,
      updated_at: at,
      updated_by: actorName(),
    });
    return at;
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
    if (method === 'POST' && suffix === '/daily-needs') {
      if (!body || typeof body !== 'object') return errorResponse(422);
      const allowed = new Set([...DAILY_CONTENT_FIELDS, 'warehouse_id']);
      if (Object.keys(body).some((key) => !allowed.has(key))) return errorResponse(422);
      if (!String(body.ship_no ?? '').trim() || !String(body.pallet_no ?? '').trim()) {
        return errorResponse(422);
      }
      const id = `need-new-${++sequence}`;
      const need = makeNeed(id, {
        warehouse_id: body.warehouse_id,
        ...Object.fromEntries(DAILY_CONTENT_FIELDS.map((field) => [field, body[field] ?? null])),
        created_at: stamp(),
        updated_at: stamp(),
        created_by: actorName(),
        updated_by: actorName(),
        version: 1,
      });
      state.needs.push(need);
      pushHistory(
        id,
        'CREATED',
        null,
        'DRAFT',
        Object.fromEntries(DAILY_CONTENT_FIELDS.map((field) => [
          field,
          { from: null, to: need[field] ?? null },
        ])),
      );
      return jsonResponse(needDetail(need), 201);
    }
    if (method === 'GET' && suffix === '/delivery-resources') return listMasters('delivery-resources', url);
    if (method === 'GET' && suffix === '/delivery-workers') return listMasters('delivery-workers', url);

    const masterMatch = /^\/delivery-(resources|workers)(?:\/([^/]+))?$/.exec(suffix);
    if (masterMatch) {
      const kind = masterMatch[1];
      const key = kind === 'resources' ? 'resources' : 'workers';
      const id = masterMatch[2] ? decodeURIComponent(masterMatch[2]) : null;
      if (method === 'POST' && !id) {
        if (!body || typeof body !== 'object') return errorResponse(422);
        const allowed = new Set(['warehouse_id', 'name', 'remark', 'is_active']);
        if (Object.keys(body).some((field) => !allowed.has(field))) return errorResponse(422);
        const at = stamp();
        const item = makeResource(
          `${kind === 'resources' ? 'res' : 'worker'}-new-${++sequence}`,
          String(body.name ?? '').trim(),
          body.is_active !== false,
          {
            warehouse_id: body.warehouse_id,
            remark: body.remark ?? null,
            created_at: at,
            updated_at: at,
          },
        );
        state[key].push(item);
        return jsonResponse(item, 201);
      }
      if (method === 'PATCH' && id) {
        if (!body || typeof body !== 'object') return errorResponse(422);
        const allowed = new Set(['name', 'remark', 'is_active']);
        if (Object.keys(body).some((field) => !allowed.has(field))) return errorResponse(422);
        const item = state[key].find((candidate) => candidate.id === id);
        if (!item) return errorResponse(404);
        if (Object.prototype.hasOwnProperty.call(body, 'name')) item.name = body.name;
        if (Object.prototype.hasOwnProperty.call(body, 'remark')) item.remark = body.remark;
        if (Object.prototype.hasOwnProperty.call(body, 'is_active')) item.is_active = body.is_active;
        item.updated_at = stamp();
        return jsonResponse(item);
      }
    }

    const needMatch = /^\/daily-needs\/([^/]+)(?:\/(.+))?$/.exec(suffix);
    if (needMatch) {
      const id = decodeURIComponent(needMatch[1]);
      const action = needMatch[2] || '';
      const need = findNeed(id);
      if (!need) return errorResponse(404);
      if (method === 'GET' && !action) return jsonResponse(needDetail(need));
      if (method === 'GET' && action === 'history') {
        const items = state.history[id] || [];
        return jsonResponse({ items: clone(items), total: items.length });
      }
      if (method === 'PATCH' && !action) {
        if (!EDITABLE.includes(need.application_status)) return errorResponse(409);
        if (!body || typeof body !== 'object') return errorResponse(422);
        if (Object.keys(body).some((field) => !CONTENT_FIELD_SET.has(field))) return errorResponse(422);
        const before = clone(need);
        const next = {};
        for (const field of DAILY_CONTENT_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(body, field)) next[field] = body[field];
        }
        if (!String(next.ship_no ?? need.ship_no).trim() || !String(next.pallet_no ?? need.pallet_no).trim()) {
          return errorResponse(422);
        }
        const at = updateNeed(need, next);
        pushHistory(
          id,
          'UPDATED',
          need.application_status,
          need.application_status,
          contentChanges(before, need),
          at,
        );
        return jsonResponse(needDetail(need));
      }
      if (method === 'PATCH' && action === 'site-status') {
        if (!body || typeof body !== 'object') return errorResponse(422);
        if (Object.keys(body).some((field) => !SITE_FIELD_SET.has(field))) return errorResponse(422);
        const before = clone(need);
        const next = {};
        for (const field of DAILY_SITE_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(body, field)) next[field] = body[field];
        }
        const at = updateNeed(need, next);
        const changes = {};
        for (const field of DAILY_SITE_FIELDS) {
          if (before[field] !== need[field]) {
            changes[field] = { from: before[field] ?? null, to: need[field] ?? null };
          }
        }
        pushHistory(
          id,
          'SITE_STATUS_UPDATED',
          need.application_status,
          need.application_status,
          changes,
          at,
        );
        return jsonResponse(needDetail(need));
      }
      if (method === 'PUT' && action === 'assignments') {
        if (!EDITABLE.includes(need.application_status)) return errorResponse(409);
        if (!body || !Array.isArray(body.assignments) || body.assignments.length === 0) {
          return errorResponse(422);
        }
        if (Object.keys(body).some((field) => field !== 'assignments')) return errorResponse(422);
        const seen = new Set();
        const next = [];
        for (const pair of body.assignments) {
          if (!pair || Object.keys(pair).some((field) => !['resource_id', 'worker_id'].includes(field))) {
            return errorResponse(422);
          }
          const key = `${pair.resource_id}\u0000${pair.worker_id}`;
          if (seen.has(key)) return errorResponse(422);
          seen.add(key);
          const resource = namesFor('resource', pair.resource_id);
          const worker = namesFor('worker', pair.worker_id);
          if (!resource || !worker || !resource.is_active || !worker.is_active
            || resource.warehouse_id !== need.warehouse_id || worker.warehouse_id !== need.warehouse_id) {
            return errorResponse(422);
          }
          next.push({
            resource_id: pair.resource_id,
            worker_id: pair.worker_id,
            resource_name: resource.name,
            worker_name: worker.name,
          });
        }
        const before = clone(need.assignments);
        const at = updateNeed(need, { assignments: next });
        pushHistory(
          id,
          'ASSIGNMENTS_UPDATED',
          need.application_status,
          need.application_status,
          { from: before, to: noteForHistory(next) },
          at,
        );
        return jsonResponse(needDetail(need));
      }
      if (method === 'POST' && action === 'application/submit') {
        if (!EDITABLE.includes(need.application_status)) return errorResponse(409);
        if (!Array.isArray(need.assignments) || need.assignments.length === 0) return errorResponse(422);
        if (body && typeof body === 'object' && Object.keys(body).length > 0) return errorResponse(422);
        const at = stamp();
        const attempt = Number(need.attempt_no || 0) + 1;
        Object.assign(need, {
          application_status: 'PENDING',
          attempt_no: attempt,
          submitted_by: actorName(),
          submitted_at: at,
          decided_by: null,
          decided_at: null,
          decision_note: null,
          rejection_reason: null,
          version: Number(need.version) + 1,
          updated_at: at,
          updated_by: actorName(),
        });
        pushHistory(id, 'SUBMITTED', 'DRAFT', 'PENDING', {
          attempt_no: attempt,
          submitted_by: actorName(),
          submitted_at: at,
          assignments: noteForHistory(need.assignments),
        }, at);
        return jsonResponse(needDetail(need));
      }
      if (method === 'POST' && action === 'application/approve') {
        if (runtime.user?.role !== 'SHIPYARD_MANAGER') return errorResponse(403);
        if (need.application_status !== 'PENDING') return errorResponse(409);
        if (body && typeof body === 'object' && Object.keys(body).some((field) => field !== 'note')) {
          return errorResponse(422);
        }
        const note = body?.note ? String(body.note).trim() : null;
        const at = stamp();
        Object.assign(need, {
          application_status: 'APPROVED',
          decided_by: actorName(),
          decided_at: at,
          decision_note: note,
          rejection_reason: null,
          version: Number(need.version) + 1,
          updated_at: at,
          updated_by: actorName(),
        });
        pushHistory(id, 'APPROVED', 'PENDING', 'APPROVED', {
          attempt_no: need.attempt_no,
          decided_by: actorName(),
          decided_at: at,
          note,
        }, at);
        return jsonResponse(needDetail(need));
      }
      if (method === 'POST' && action === 'application/reject') {
        if (runtime.user?.role !== 'SHIPYARD_MANAGER') return errorResponse(403);
        if (need.application_status !== 'PENDING') return errorResponse(409);
        if (body && typeof body === 'object' && Object.keys(body).some((field) => field !== 'reason')) {
          return errorResponse(422);
        }
        const reason = String(body?.reason ?? '').trim();
        if (!reason || reason.length > 500) return errorResponse(422);
        const at = stamp();
        Object.assign(need, {
          application_status: 'REJECTED',
          decided_by: actorName(),
          decided_at: at,
          decision_note: null,
          rejection_reason: reason,
          version: Number(need.version) + 1,
          updated_at: at,
          updated_by: actorName(),
        });
        pushHistory(id, 'REJECTED', 'PENDING', 'REJECTED', {
          attempt_no: need.attempt_no,
          decided_by: actorName(),
          decided_at: at,
          reason,
        }, at);
        return jsonResponse(needDetail(need));
      }
    }
    throw new Error(`Unexpected mock API request: ${method} ${pathname}`);
  }

  function noteForHistory(assignments) {
    return assignments.map((item) => ({
      resource_id: item.resource_id,
      worker_id: item.worker_id,
      resource_name: item.resource_name,
      worker_name: item.worker_name,
    }));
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

  return {
    state,
    calls,
    handle,
    fault(method, matcher, fault = {}) {
      faults.push({ method, matcher, ...fault });
    },
  };
}

let server;

function installServer(config = {}) {
  server = createServer(config);
  for (const mock of Object.values(api)) mock.mockReset();
  api.get.mockImplementation((path, options) => server.handle('GET', path, undefined, options));
  api.post.mockImplementation((path, body) => server.handle('POST', path, body));
  api.patch.mockImplementation((path, body) => server.handle('PATCH', path, body));
  api.put.mockImplementation((path, body) => server.handle('PUT', path, body));
  api.delete.mockImplementation((path) => server.handle('DELETE', path));
  return server;
}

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

function setValue(elementOrId, value) {
  const element = typeof elementOrId === 'string'
    ? document.getElementById(elementOrId)
    : elementOrId;
  if (!element) throw new Error(`Element not found: ${elementOrId}`);
  fireEvent.change(element, { target: { value } });
}

function toggleDailyFilter(field, value) {
  if (!screen.queryByTestId(`daily-needs-filter-${field}-menu`)) {
    fireEvent.click(screen.getByTestId(`daily-needs-filter-${field}-button`));
  }
  fireEvent.click(screen.getByTestId(`daily-needs-filter-${field}-option-${value}`));
}

function callsTo(method, pathSuffix) {
  return server.calls.filter((call) => (
    call.method === method && call.pathname.endsWith(pathSuffix)
  ));
}

async function openDetail(id, statusText) {
  fireEvent.click(await screen.findByTestId(`daily-need-view-${id}`));
  await waitFor(() => {
    expect(screen.getByTestId('detail-status')).toHaveTextContent(statusText);
  });
}

function closeTopDialog(name) {
  const dialog = screen.getByRole('dialog', { name });
  fireEvent.click(within(dialog).getByRole('button', { name: /关闭/ }));
}

function asManager() {
  runtime.user = { role: 'SHIPYARD_MANAGER', allowed_pages: ['shipyard-outbound'] };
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

describe('F195 日需工作台：权限与列表', () => {
  it('无页面权限或无可用仓：显示空态且不发任何业务请求', async () => {
    runtime.user = { role: 'USER', allowed_pages: ['inventory', 'audit-log'] };
    installServer();
    const first = renderPage();
    expect(screen.getByTestId('daily-needs-no-access')).toHaveTextContent('没有日需表权限');
    expect(screen.queryByRole('tab')).toBeNull();
    for (const mock of Object.values(api)) expect(mock).not.toHaveBeenCalled();
    first.unmount();

    runtime.user = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
    runtime.warehouseId = null;
    runtime.warehouse = null;
    runtime.warehouses = [];
    installServer();
    renderPage();
    expect(screen.getByTestId('daily-needs-no-warehouse')).toHaveTextContent('请先在顶部选择仓库');
    expect(screen.queryByRole('tab')).toBeNull();
    for (const mock of Object.values(api)) expect(mock).not.toHaveBeenCalled();
  });

  it('VIEWER 只读：能看列表、详情与历史，无任何写入口且不加载资源选项', async () => {
    asViewer();
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.queryByTestId('daily-needs-new')).toBeNull();

    await openDetail('need-draft', '草稿');
    expect(screen.getByTestId('detail-readonly')).toBeInTheDocument();
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车A × 张三');
    expect(screen.getByTestId('site-readonly')).toBeInTheDocument();
    expect(screen.getByTestId('history-empty')).toHaveTextContent('暂无操作历史');
    expect(screen.queryByTestId('detail-edit-content')).toBeNull();
    expect(screen.queryByTestId('submit-application')).toBeNull();
    expect(screen.queryByTestId('assignments-editor')).toBeNull();
    expect(screen.queryByTestId('site-status-form')).toBeNull();
    expect(screen.queryByTestId('daily-needs-new')).toBeNull();
    expect(screen.queryByTestId('approve-application')).toBeNull();
    expect(screen.queryByTestId('open-reject')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(callsTo('GET', '/delivery-resources')).toHaveLength(0);
    expect(callsTo('GET', '/delivery-workers')).toHaveLength(0);
  });

  it('F231 精简主表展示关键字段与驳回原因；经典列多选 OR/AND、清除与真实空态', async () => {
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    await waitFor(() => expect(screen.getByTestId('daily-needs-filter-status-button')).not.toBeDisabled());
    expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('草稿');
    expect(screen.getByTestId('daily-need-row-need-draft')).toHaveTextContent('草稿申请人');
    expect(screen.getByTestId('daily-need-row-need-pending')).toHaveTextContent('待审批');
    expect(screen.getByTestId('daily-need-row-need-approved')).toHaveTextContent('已同意');
    const rejectedRow = screen.getByTestId('daily-need-row-need-rejected');
    expect(rejectedRow).toHaveTextContent('已驳回');
    expect(rejectedRow).toHaveTextContent('SHIP-REJECTED');
    expect(rejectedRow).toHaveTextContent('PALLET-REJECTED');
    expect(rejectedRow).toHaveTextContent('驳回申请人');
    expect(rejectedRow).toHaveTextContent('未到');
    expect(rejectedRow).not.toHaveTextContent('数量不符');
    fireEvent.click(screen.getByTestId('daily-need-view-need-rejected'));
    const rejectionDetail = await screen.findByTestId('detail-rejection-reason');
    await waitFor(() => expect(screen.getByTestId('detail-rejection-reason'))
      .toHaveTextContent('<img src=x onerror=alert(1)>数量不符'));
    expect(rejectionDetail.querySelector('img')).toBeNull();
    closeTopDialog('日需详情');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByTestId('daily-need-input-need-draft-applicant_name')).toBeNull();
    expect(screen.queryByTestId('daily-need-site-input-need-rejected-arrival_status')).toBeNull();
    expect(screen.queryByLabelText(/关键词/)).toBeNull();
    fireEvent.click(screen.getByTestId('daily-needs-filter-status-button'));
    toggleDailyFilter('status', 'PENDING');
    await waitFor(() => {
      expect(screen.queryByTestId('daily-need-row-need-draft')).toBeNull();
      expect(screen.getByTestId('daily-need-row-need-pending')).toBeInTheDocument();
    });
    let filtered = callsTo('GET', '/daily-needs').at(-1).url.searchParams;
    expect(filtered.getAll('application_status')).toEqual(['PENDING']);
    expect(filtered.get('offset')).toBe('0');
    expect(filtered.get('limit')).toBe('20');
    toggleDailyFilter('status', 'DRAFT');
    await waitFor(() => {
      expect(screen.getByTestId('daily-need-row-need-draft')).toBeInTheDocument();
      expect(screen.getByTestId('daily-need-row-need-pending')).toBeInTheDocument();
    });
    filtered = callsTo('GET', '/daily-needs').at(-1).url.searchParams;
    expect([...filtered.getAll('application_status')].sort()).toEqual(['DRAFT', 'PENDING']);
    toggleDailyFilter('status', 'DRAFT');
    await waitFor(() => expect(screen.queryByTestId('daily-need-row-need-draft')).toBeNull());
    fireEvent.click(screen.getByTestId('daily-needs-filter-status-button'));
    toggleDailyFilter('ship-no', 'SHIP-PENDING');
    toggleDailyFilter('pallet-no', 'PALLET-PENDING');
    await waitFor(() => {
      filtered = callsTo('GET', '/daily-needs').at(-1).url.searchParams;
      expect(filtered.getAll('ship_no')).toEqual(['SHIP-PENDING']);
      expect(filtered.getAll('pallet_no')).toEqual(['PALLET-PENDING']);
      expect(filtered.getAll('application_status')).toEqual(['PENDING']);
      expect(filtered.has('q')).toBe(false);
      expect(filtered.get('limit')).toBe('20');
      expect(filtered.get('offset')).toBe('0');
    });
    expect(screen.getByTestId('daily-needs-active-filters')).toHaveTextContent('SHIP-PENDING');
    toggleDailyFilter('ship-no', 'SHIP-APPROVED');
    toggleDailyFilter('ship-no', 'SHIP-PENDING');
    await waitFor(() => expect(screen.queryByTestId('daily-need-row-need-pending')).toBeNull());
    await screen.findByTestId('daily-needs-empty-filtered');
    expect(screen.getByTestId('daily-needs-empty-filter-summary')).toHaveTextContent('PENDING');
    expect(screen.queryByTestId('daily-needs-table')).toBeNull();
    expect(screen.queryByTestId('daily-needs-pagination')).toBeNull();
    fireEvent.click(screen.getByTestId('daily-needs-empty-clear-filters'));
    await waitFor(() => expect(screen.getByTestId('daily-need-row-need-draft')).toBeInTheDocument());
    filtered = callsTo('GET', '/daily-needs').at(-1).url.searchParams;
    expect(filtered.has('application_status')).toBe(false);
    expect(filtered.has('ship_no')).toBe(false);
    expect(filtered.has('pallet_no')).toBe(false);
    expect(screen.queryByTestId('daily-needs-empty-filtered')).toBeNull();
  });
  it('分页只按后端 total 翻页，不把首页当全量', async () => {
    const needs = Array.from({ length: 25 }, (_, index) => makeNeed(`need-page-${index + 1}`, {
      ship_no: `SHIP-PAGE-${index + 1}`,
    }));
    installServer({ needs });
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.getByTestId('daily-needs-pagination')).toHaveTextContent('第 1 / 2 页 · 共 25 条');
    expect(screen.getAllByTestId(/^daily-need-row-/)).toHaveLength(20);
    expect(screen.getByTestId('daily-needs-prev')).toBeDisabled();
    expect(screen.getByTestId('daily-needs-next')).toBeEnabled();

    fireEvent.click(screen.getByTestId('daily-needs-next'));
    await waitFor(() => {
      expect(screen.getByTestId('daily-needs-pagination')).toHaveTextContent('第 2 / 2 页 · 共 25 条');
      expect(screen.getAllByTestId(/^daily-need-row-/)).toHaveLength(5);
    });
    expect(screen.getByTestId('daily-need-row-need-page-25')).toBeInTheDocument();
    expect(screen.queryByTestId('daily-need-row-need-page-1')).toBeNull();
    expect(screen.getByTestId('daily-needs-next')).toBeDisabled();
    expect(screen.getByTestId('daily-needs-prev')).toBeEnabled();
    const offsets = callsTo('GET', '/daily-needs').map((call) => call.url.searchParams.get('offset'));
    expect(offsets).toEqual(['0', '20']);
    expect(callsTo('GET', '/daily-needs').every((call) => call.url.searchParams.get('limit') === '20')).toBe(true);

    fireEvent.click(screen.getByTestId('daily-needs-prev'));
    await waitFor(() => {
      expect(screen.getByTestId('daily-need-row-need-page-1')).toBeInTheDocument();
    });
  });

  it('列表失败显示本地文案与重试，不回显服务端原文，重试可恢复', async () => {
    installServer();
    server.fault('GET', DAILY, { status: 503 });
    renderPage();
    const alert = await screen.findByTestId('daily-needs-error');
    expect(alert).toHaveTextContent('操作失败，请稍后重试');
    expect(alert).not.toHaveTextContent('SECRET_BACKEND_ERROR');
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await screen.findByTestId('daily-needs-table');
    expect(screen.getByTestId('daily-need-row-need-draft')).toBeInTheDocument();
    expect(callsTo('GET', '/daily-needs')).toHaveLength(2);
  });

  it('切仓立即清旧数据并 abort 旧请求，迟到的旧仓响应不落 UI', async () => {
    const needs = [
      makeNeed('old-need', { ship_no: '旧仓日需', warehouse_id: 1 }),
      makeNeed('new-need', { ship_no: '新仓日需', warehouse_id: 2 }),
    ];
    installServer({ needs });
    const gate = deferred();
    const original = server.handle;
    let held = false;
    server.handle = async (method, path, body, options) => {
      const result = await original(method, path, body, options);
      if (!held && method === 'GET' && path.startsWith(`${DAILY}?`)
        && new URL(path, 'http://mock.local').searchParams.get('warehouse_id') === '1') {
        held = true;
        await gate.promise;
      }
      return result;
    };
    const view = renderPage();
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs')).toHaveLength(1);
    });
    expect(screen.queryByTestId('daily-need-row-old-need')).toBeNull();

    runtime.warehouseId = 2;
    runtime.warehouse = { warehouse_id: 2, warehouse_name: '乙仓' };
    runtime.warehouses = [
      { warehouse_id: 1, warehouse_name: '甲仓' },
      { warehouse_id: 2, warehouse_name: '乙仓' },
    ];
    view.rerender(pageTree());
    await screen.findByTestId('daily-need-row-new-need');
    expect(screen.queryByTestId('daily-need-row-old-need')).toBeNull();
    const oldCall = callsTo('GET', '/daily-needs')[0];
    expect(oldCall.url.searchParams.get('warehouse_id')).toBe('1');
    expect(oldCall.options.signal).toBeInstanceOf(AbortSignal);
    expect(oldCall.options.signal.aborted).toBe(true);

    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    expect(screen.queryByTestId('daily-need-row-old-need')).toBeNull();
    expect(screen.getByTestId('daily-need-row-new-need')).toBeInTheDocument();
  });
});

describe('F195 日需工作台：配送基础资料', () => {
  it('只读列表不截断 205 条，VIEWER 无新增/编辑/启停入口', async () => {
    asViewer();
    const resources = Array.from({ length: 205 }, (_, index) => (
      makeResource(`res-many-${index + 1}`, `配送资源 ${index + 1}`)
    ));
    installServer({ resources });
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: '配送资源' }));
    await screen.findByTestId('masters-list');
    expect(screen.getAllByTestId(/^master-row-/)).toHaveLength(205);
    expect(screen.getByTestId('master-row-res-many-205')).toHaveTextContent('配送资源 205');
    expect(screen.getByTestId('masters-list').closest('table')).toBeInTheDocument();
    expect(screen.queryByTestId('masters-new')).toBeNull();
    expect(screen.queryByTestId(/^master-edit-/)).toBeNull();
    expect(screen.queryByTestId(/^master-toggle-/)).toBeNull();
    const call = callsTo('GET', '/delivery-resources')[0];
    expect(call.url.searchParams.get('warehouse_id')).toBe('1');
    expect(call.url.searchParams.get('include_inactive')).toBeNull();
    expect(call.url.searchParams.get('limit')).toBeNull();
    expect(call.url.searchParams.get('offset')).toBeNull();
  });

  it('含停用切换、校验/422 重试/双击防重、新建编辑与启停恢复均重取，绝不硬删除', async () => {
    installServer();
    renderPage();
    fireEvent.click(screen.getByRole('tab', { name: '配送资源' }));
    await screen.findByTestId('masters-list');
    expect(screen.getAllByTestId(/^master-row-/)).toHaveLength(2);
    expect(screen.queryByText('停用叉车')).toBeNull();
    expect(callsTo('GET', '/delivery-resources')[0].url.searchParams.get('include_inactive')).toBeNull();

    fireEvent.click(screen.getByTestId('masters-include-inactive'));
    await screen.findByTestId('master-row-res-off');
    const includeCall = callsTo('GET', '/delivery-resources').at(-1);
    expect(includeCall.url.searchParams.get('include_inactive')).toBe('1');
    expect(screen.getByTestId('master-row-res-off')).toHaveTextContent('已停用');

    fireEvent.click(screen.getByTestId('masters-new'));
    await screen.findByTestId('master-form');
    fireEvent.click(screen.getByTestId('master-save'));
    expect(screen.getByTestId('master-form-error')).toHaveTextContent('名称为必填项');
    expect(api.post).not.toHaveBeenCalled();

    setValue('daily-need-master-name', '名'.repeat(101));
    fireEvent.click(screen.getByTestId('master-save'));
    expect(screen.getByTestId('master-form-error')).toHaveTextContent('名称不能超过 100 个字符');
    expect(api.post).not.toHaveBeenCalled();

    setValue('daily-need-master-name', ' 叉车C ');
    setValue('daily-need-master-remark', ' 临时备注 ');
    server.fault('POST', RESOURCES, { status: 422 });
    fireEvent.click(screen.getByTestId('master-save'));
    await waitFor(() => {
      expect(screen.getByTestId('master-form-error')).toHaveTextContent('填写内容未通过校验');
    });
    expect(screen.getByTestId('master-form-error')).not.toHaveTextContent('SECRET_BACKEND_ERROR');
    expect(screen.getByTestId('master-form')).toBeInTheDocument();
    expect(document.getElementById('daily-need-master-name').value).toBe(' 叉车C ');
    expect(document.getElementById('daily-need-master-remark').value).toBe(' 临时备注 ');

    fireEvent.click(screen.getByTestId('master-save'));
    fireEvent.click(screen.getByTestId('master-save'));
    await waitFor(() => {
      expect(screen.getByTestId('masters-success')).toHaveTextContent('基础资料已保存');
    });
    const posts = callsTo('POST', '/delivery-resources');
    expect(posts).toHaveLength(2);
    expect(posts.at(-1).body).toEqual({ warehouse_id: 1, name: '叉车C', remark: '临时备注' });
    const created = server.state.resources.find((item) => item.name === '叉车C');
    await screen.findByTestId(`master-row-${created.id}`);
    expect(screen.getByTestId(`master-row-${created.id}`)).toHaveTextContent('启用');

    const getsAfterCreate = callsTo('GET', '/delivery-resources').length;
    fireEvent.click(screen.getByTestId(`master-edit-${created.id}`));
    await screen.findByTestId('master-form');
    expect(document.getElementById('daily-need-master-name').value).toBe('叉车C');
    setValue('daily-need-master-name', '叉车C改');
    setValue('daily-need-master-remark', '');
    fireEvent.click(screen.getByTestId('master-save'));
    await waitFor(() => {
      expect(screen.getByTestId(`master-row-${created.id}`)).toHaveTextContent('叉车C改');
    });
    const editCall = callsTo('PATCH', `/delivery-resources/${created.id}`).at(-1);
    expect(editCall.body).toEqual({ name: '叉车C改', remark: null });
    expect(callsTo('GET', '/delivery-resources').length).toBeGreaterThan(getsAfterCreate);

    fireEvent.click(screen.getByTestId(`master-toggle-${created.id}`));
    await waitFor(() => {
      expect(server.state.resources.find((item) => item.id === created.id).is_active).toBe(false);
      expect(screen.getByTestId(`master-row-${created.id}`)).toHaveTextContent('已停用');
    });
    expect(callsTo('PATCH', `/delivery-resources/${created.id}`).at(-1).body).toEqual({ is_active: false });

    fireEvent.click(screen.getByTestId(`master-toggle-${created.id}`));
    await waitFor(() => {
      expect(server.state.resources.find((item) => item.id === created.id).is_active).toBe(true);
      expect(screen.getByTestId(`master-row-${created.id}`)).toHaveTextContent('启用');
    });
    expect(callsTo('PATCH', `/delivery-resources/${created.id}`).at(-1).body).toEqual({ is_active: true });
    expect(api.delete).not.toHaveBeenCalled();
    expect(server.state.resources).toHaveLength(4);
  });

  it('配送员面板对称；基础资料 401/403/404/409/422/网络错误均本地提示并可重试', async () => {
    const cases = [
      [401, '登录已失效'],
      [403, '当前账号没有此操作的权限'],
      [404, '记录不存在或已被删除'],
      [409, '数据状态已变化'],
      [422, '填写内容未通过校验'],
      ['network', '网络连接失败'],
    ];
    for (const [status, expected] of cases) {
      cleanup();
      installServer();
      if (status === 'network') server.fault('GET', WORKERS, { network: true });
      else server.fault('GET', WORKERS, { status });
      renderPage();
      fireEvent.click(screen.getByRole('tab', { name: '配送员' }));
      const alert = await screen.findByTestId('masters-error');
      expect(alert).toHaveTextContent(expected);
      expect(alert).not.toHaveTextContent('SECRET');
      expect(alert).not.toHaveTextContent('Failed to fetch');
      fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
      await screen.findByTestId('masters-list');
      expect(screen.getByTestId('master-row-worker-1')).toHaveTextContent('张三');
    }
    expect(errorCodeFromStatus(400)).toBe('invalid');
  });
});

describe('F195 日需工作台：内容、申请与审批', () => {
  it('新建日需本地校验必填/长度/完成时间；载荷只含内容字段，成功后进详情并刷新列表', async () => {
    installServer({ needs: [] });
    renderPage();
    await screen.findByTestId('daily-needs-empty');
    fireEvent.click(screen.getByTestId('daily-needs-new'));
    await screen.findByTestId('daily-need-create-form');

    fireEvent.click(screen.getByTestId('daily-need-create-save'));
    expect(screen.getByTestId('daily-need-create-error')).toHaveTextContent('工程号为必填项');
    expect(api.post).not.toHaveBeenCalled();

    setValue('daily-need-create-ship_no', '船'.repeat(256));
    setValue('daily-need-create-pallet_no', 'P-NEW');
    fireEvent.click(screen.getByTestId('daily-need-create-save'));
    expect(screen.getByTestId('daily-need-create-error')).toHaveTextContent('工程号不能超过 255 个字符');
    expect(api.post).not.toHaveBeenCalled();

    setValue('daily-need-create-ship_no', ' SHIP-NEW ');
    setValue('daily-need-create-pallet_no', '  PALLET-NEW  ');
    const optionalValues = {
      section_no: ' SEC-NEW ',
      pallet_name: '新托盘',
      work_order_status: 'WO-OPEN',
      applicant_name: '李申请',
      delivery_address: ' 二号门 ',
      contact_name: '李四',
      contact_phone: '13900000000',
      demand_window_text: ' 下午 14:00-16:00 ',
      arrival_status: '未到厂',
      confirmation_status: '未确认',
      confirmed_by: '李确认',
      completed_at: '2026-12-28 10:00',
    };
    for (const [field, value] of Object.entries(optionalValues)) {
      setValue(`daily-need-create-${field}`, value);
    }
    fireEvent.click(screen.getByTestId('daily-need-create-save'));
    expect(screen.getByTestId('daily-need-create-error')).toHaveTextContent('带时区的 ISO-8601');
    expect(api.post).not.toHaveBeenCalled();

    const completedAt = '2026-12-28T10:00:00+08:00';
    setValue('daily-need-create-completed_at', completedAt);
    fireEvent.click(screen.getByTestId('daily-need-create-save'));
    await waitFor(() => {
      expect(screen.getByTestId('detail-status')).toHaveTextContent('草稿');
      expect(screen.getByTestId('detail-content')).toHaveTextContent('SHIP-NEW');
    });

    const posts = callsTo('POST', '/daily-needs');
    expect(posts).toHaveLength(1);
    const body = posts[0].body;
    expect(Object.keys(body).sort()).toEqual([...DAILY_CONTENT_FIELDS, 'warehouse_id'].sort());
    expect(body).toMatchObject({
      warehouse_id: 1,
      ship_no: 'SHIP-NEW',
      pallet_no: 'PALLET-NEW',
      section_no: 'SEC-NEW',
      pallet_name: '新托盘',
      work_order_status: 'WO-OPEN',
      applicant_name: '李申请',
      department: null,
      delivery_address: '二号门',
      contact_name: '李四',
      contact_phone: '13900000000',
      demand_window_text: '下午 14:00-16:00',
      arrival_status: '未到厂',
      confirmation_status: '未确认',
      confirmed_by: '李确认',
      completed_at: completedAt,
    });
    expect(body).not.toHaveProperty('application_status');
    expect(body).not.toHaveProperty('assignments');
    expect(screen.queryByTestId('daily-need-create-form')).toBeNull();
    expect(screen.getByTestId('daily-need-detail')).toHaveTextContent('新托盘');
    expect(server.state.needs).toHaveLength(1);
    expect(server.state.needs[0].application_status).toBe('DRAFT');
    expect(callsTo('GET', '/daily-needs').length).toBeGreaterThanOrEqual(2);
    expect(callsTo('GET', '/daily-needs/need-new-1').length).toBeGreaterThanOrEqual(1);
  });

  it('内容编辑只 PATCH 内容字段；PENDING/APPROVED 禁编辑且 ADMIN 不出现审批按钮', async () => {
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    await openDetail('need-draft', '草稿');
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());

    fireEvent.click(screen.getByTestId('detail-edit-content'));
    await screen.findByTestId('content-form');
    setValue('daily-need-content-ship_no', ' SHIP-DRAFT-2 ');
    setValue('daily-need-content-department', '');
    setValue('daily-need-content-contact_name', '新联系人');
    fireEvent.click(screen.getByTestId('content-save'));
    await waitFor(() => {
      expect(screen.getByTestId('detail-success')).toHaveTextContent('日需内容已保存');
      expect(screen.getByTestId('detail-content')).toHaveTextContent('SHIP-DRAFT-2');
    });
    const patch = callsTo('PATCH', '/daily-needs/need-draft').at(-1);
    expect(Object.keys(patch.body).sort()).toEqual([...DAILY_CONTENT_FIELDS].sort());
    expect(patch.body).toMatchObject({
      ship_no: 'SHIP-DRAFT-2',
      department: null,
      contact_name: '新联系人',
    });
    expect(patch.body).not.toHaveProperty('application_status');
    expect(patch.body).not.toHaveProperty('assignments');
    expect(screen.getByTestId('detail-status')).toHaveTextContent('草稿');

    closeTopDialog('日需详情');
    await waitFor(() => expect(screen.queryByTestId('daily-need-detail')).toBeNull());

    await openDetail('need-pending', '待审批');
    expect(screen.getByTestId('detail-locked')).toHaveTextContent('待审批：内容与资源安排已锁定');
    expect(screen.queryByTestId('detail-edit-content')).toBeNull();
    expect(screen.queryByTestId('submit-application')).toBeNull();
    expect(screen.queryByTestId('assignments-editor')).toBeNull();
    expect(screen.queryByTestId('assignments-add')).toBeNull();
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车B × 李四');
    expect(screen.queryByTestId('approve-application')).toBeNull();
    expect(screen.queryByTestId('open-reject')).toBeNull();

    closeTopDialog('日需详情');
    await waitFor(() => expect(screen.queryByTestId('daily-need-detail')).toBeNull());
    await openDetail('need-approved', '已同意');
    expect(screen.getByTestId('detail-locked')).toHaveTextContent('已同意：内容与资源安排已锁定');
    expect(screen.queryByTestId('detail-edit-content')).toBeNull();
    expect(screen.queryByTestId('submit-application')).toBeNull();
    expect(screen.queryByTestId('assignments-editor')).toBeNull();
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车A × 李四');
    expect(screen.queryByTestId('approve-application')).toBeNull();
    expect(screen.queryByTestId('open-reject')).toBeNull();
    expect(screen.getByTestId('site-status-form')).toBeInTheDocument();
  });

  it('经理 DRAFT→PENDING→APPROVED：双击只提交一次，成功后重取详情/列表并锁定', async () => {
    asManager();
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    await openDetail('need-draft', '草稿');
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());
    const detailGetsBeforeSubmit = callsTo('GET', '/daily-needs/need-draft').length;
    const listGetsBeforeSubmit = callsTo('GET', '/daily-needs').length;

    fireEvent.click(screen.getByTestId('submit-application'));
    fireEvent.click(screen.getByTestId('submit-application'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-draft').length).toBeGreaterThan(detailGetsBeforeSubmit);
      expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listGetsBeforeSubmit);
      expect(screen.getByTestId('detail-status')).toHaveTextContent('待审批');
    });
    const submits = callsTo('POST', '/application/submit');
    expect(submits).toHaveLength(1);
    expect(submits[0].body).toEqual({});
    expect(screen.getByTestId('detail-success')).toHaveTextContent('申请已提交');
    expect(screen.queryByTestId('submit-application')).toBeNull();
    expect(screen.queryByTestId('detail-edit-content')).toBeNull();
    expect(screen.queryByTestId('assignments-editor')).toBeNull();
    expect(screen.getByTestId('detail-locked')).toHaveTextContent('待审批');
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车A × 张三');
    const approve = await screen.findByTestId('approve-application');
    expect(approve).toBeInTheDocument();
    expect(screen.getByTestId('open-reject')).toBeInTheDocument();

    setValue('daily-need-approval-note', '  同意放行  ');
    const detailGetsBeforeApprove = callsTo('GET', '/daily-needs/need-draft').length;
    const listGetsBeforeApprove = callsTo('GET', '/daily-needs').length;
    fireEvent.click(screen.getByTestId('approve-application'));
    fireEvent.click(screen.getByTestId('approve-application'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-draft').length).toBeGreaterThan(detailGetsBeforeApprove);
      expect(callsTo('GET', '/daily-needs').length).toBeGreaterThan(listGetsBeforeApprove);
      expect(screen.getByTestId('detail-status')).toHaveTextContent('已同意');
    });
    const approves = callsTo('POST', '/application/approve');
    expect(approves).toHaveLength(1);
    expect(approves[0].body).toEqual({ note: '同意放行' });
    expect(screen.getByTestId('detail-success')).toHaveTextContent('已同意申请');
    expect(screen.getByTestId('detail-locked')).toHaveTextContent('已同意');
    expect(screen.queryByTestId('approve-application')).toBeNull();
    expect(screen.queryByTestId('open-reject')).toBeNull();
    expect(screen.queryByTestId('detail-edit-content')).toBeNull();
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车A × 张三');
    expect(screen.queryByTestId('assignments-editor')).toBeNull();
  });

  it('经理驳回校验必填/500；REJECTED 可改再提交，空备注同意，历史保留并转义', async () => {
    asManager();
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    await openDetail('need-pending', '待审批');
    await screen.findByTestId('open-reject');

    fireEvent.click(screen.getByTestId('open-reject'));
    const rejectDialog = await screen.findByRole('dialog', { name: '驳回申请' });
    fireEvent.click(within(rejectDialog).getByTestId('confirm-reject'));
    expect(screen.getByTestId('reject-error')).toHaveTextContent('驳回原因为必填项');
    expect(callsTo('POST', '/application/reject')).toHaveLength(0);

    setValue('daily-need-reject-reason', '原'.repeat(501));
    fireEvent.click(screen.getByTestId('confirm-reject'));
    expect(screen.getByTestId('reject-error')).toHaveTextContent('驳回原因不能超过 500 个字符');
    expect(callsTo('POST', '/application/reject')).toHaveLength(0);

    const reason = '资料不足 <img src=x onerror=alert(1)>';
    setValue('daily-need-reject-reason', `  ${reason}  `);
    fireEvent.click(screen.getByTestId('confirm-reject'));
    fireEvent.click(screen.getByTestId('confirm-reject'));
    const detailGetsBeforeReject = callsTo('GET', '/daily-needs/need-pending').length;
    await waitFor(() => {
      expect(screen.getByTestId('detail-status')).toHaveTextContent('已驳回');
      expect(callsTo('GET', '/daily-needs/need-pending').length).toBeGreaterThan(detailGetsBeforeReject);
    });
    const rejects = callsTo('POST', '/application/reject');
    expect(rejects).toHaveLength(1);
    expect(rejects[0].body).toEqual({ reason });
    expect(screen.queryByRole('dialog', { name: '驳回申请' })).toBeNull();
    expect(screen.getByTestId('detail-rejection-reason')).toHaveTextContent(reason);
    expect(document.querySelector('.daily-need-detail img')).toBeNull();
    expect(screen.getByTestId('detail-success')).toHaveTextContent('已驳回申请');
    expect(screen.getByTestId('detail-edit-content')).toBeInTheDocument();
    expect(screen.getByTestId('submit-application')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('detail-edit-content'));
    await screen.findByTestId('content-form');
    setValue('daily-need-content-pallet_no', 'PALLET-FIXED');
    setValue('daily-need-content-applicant_name', '改后申请人');
    fireEvent.click(screen.getByTestId('content-save'));
    await waitFor(() => {
      expect(screen.getByTestId('detail-content')).toHaveTextContent('PALLET-FIXED');
      expect(screen.getByTestId('detail-content')).toHaveTextContent('改后申请人');
      expect(screen.getByTestId('detail-status')).toHaveTextContent('已驳回');
    });
    const contentPatch = callsTo('PATCH', '/daily-needs/need-pending').at(-1);
    expect(Object.keys(contentPatch.body).sort()).toEqual([...DAILY_CONTENT_FIELDS].sort());
    expect(contentPatch.body).toMatchObject({ pallet_no: 'PALLET-FIXED', applicant_name: '改后申请人' });
    expect(contentPatch.body).not.toHaveProperty('application_status');

    const detailGetsBeforeResubmit = callsTo('GET', '/daily-needs/need-pending').length;
    fireEvent.click(screen.getByTestId('submit-application'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-pending').length).toBeGreaterThan(detailGetsBeforeResubmit);
      expect(screen.getByTestId('detail-status')).toHaveTextContent('待审批');
    });
    expect(screen.queryByTestId('detail-rejection-reason')).toBeNull();
    expect(callsTo('POST', '/application/submit')).toHaveLength(1);
    await waitFor(() => {
      expect(screen.getByTestId('history-list')).toHaveTextContent('驳回申请');
      expect(screen.getByTestId('history-list')).toHaveTextContent(reason);
    });
    expect(document.querySelector('.daily-need-history img')).toBeNull();

    const approve = await screen.findByTestId('approve-application');
    expect(document.getElementById('daily-need-approval-note').value).toBe('');
    const detailGetsBeforeApprove = callsTo('GET', '/daily-needs/need-pending').length;
    fireEvent.click(approve);
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-pending').length).toBeGreaterThan(detailGetsBeforeApprove);
      expect(screen.getByTestId('detail-status')).toHaveTextContent('已同意');
    });
    const approves = callsTo('POST', '/application/approve');
    expect(approves).toHaveLength(1);
    expect(approves[0].body).toEqual({});
    await waitFor(() => {
      const history = screen.getByTestId('history-list');
      expect(history).toHaveTextContent('驳回申请');
      expect(history).toHaveTextContent('同意申请');
      expect(history).toHaveTextContent('提交申请');
      expect(history).toHaveTextContent(reason);
    });
    expect(document.querySelector('.daily-need-history img')).toBeNull();
    expect(server.state.history['need-pending'].map((entry) => entry.type)).toEqual([
      'REJECTED', 'UPDATED', 'SUBMITTED', 'APPROVED',
    ]);
  });

  it('经理审批遇 422/403/网络失败显示本地原因可重试，409 重取已变更服务端状态并锁定', async () => {
    asManager();
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    await openDetail('need-pending', '待审批');
    await screen.findByTestId('approve-application');
    const failures = [
      [{ status: 422 }, '填写内容未通过校验'],
      [{ status: 403 }, '当前账号没有此操作的权限'],
      [{ network: true }, '网络连接失败'],
    ];
    for (const [fault, expected] of failures) {
      server.fault('POST', `${DAILY}/need-pending/application/approve`, fault);
      fireEvent.click(screen.getByTestId('approve-application'));
      await waitFor(() => {
        expect(screen.getByTestId('detail-action-error')).toHaveTextContent(expected);
      });
      const alert = screen.getByTestId('detail-action-error');
      expect(alert).not.toHaveTextContent('SECRET');
      expect(alert).not.toHaveTextContent('Failed to fetch');
      expect(screen.getByTestId('detail-status')).toHaveTextContent('待审批');
      expect(screen.getByTestId('approve-application')).toBeInTheDocument();
      expect(server.state.needs.find((item) => item.id === 'need-pending').application_status)
        .toBe('PENDING');
    }
    expect(callsTo('POST', '/application/approve')).toHaveLength(3);
    expect(screen.queryByTestId('detail-success')).toBeNull();
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车B × 李四');

    const stored = server.state.needs.find((item) => item.id === 'need-pending');
    Object.assign(stored, {
      application_status: 'APPROVED',
      decided_by: '其他经理',
      decided_at: '2026-12-28T16:00:00+08:00',
      decision_note: '已由其他经理办理',
      version: stored.version + 1,
    });
    const detailGetsBefore = callsTo('GET', '/daily-needs/need-pending').length;
    fireEvent.click(screen.getByTestId('approve-application'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-pending').length).toBeGreaterThan(detailGetsBefore);
      expect(screen.getByTestId('detail-status')).toHaveTextContent('已同意');
      expect(screen.getByTestId('detail-action-error')).toHaveTextContent('数据状态已变化');
    });
    expect(callsTo('POST', '/application/approve')).toHaveLength(4);
    expect(screen.getByTestId('detail-action-error')).not.toHaveTextContent('SECRET');
    expect(screen.queryByTestId('approve-application')).toBeNull();
    expect(screen.queryByTestId('open-reject')).toBeNull();
    expect(screen.getByTestId('detail-locked')).toHaveTextContent('已同意');
    expect(stored.decided_by).toBe('其他经理');
    expect(stored.decision_note).toBe('已由其他经理办理');
    expect(screen.queryByTestId('detail-success')).toBeNull();
  });
});

describe('F195 日需工作台：资源安排与现场状态', () => {
  function fiveByFiveConfig() {
    return {
      resources: [
        ...Array.from({ length: 5 }, (_, index) => makeResource(`res-${index + 1}`, `资源${index + 1}`)),
        makeResource('res-off', '停用资源', false),
      ],
      workers: [
        ...Array.from({ length: 5 }, (_, index) => makeWorker(`w-${index + 1}`, `配送员${index + 1}`)),
        makeWorker('worker-off', '停用配送员', false),
      ],
      needs: [makeNeed('need-many', { ship_no: 'SHIP-MANY', assignments: [] })],
    };
  }

  it('资源安排可动态添加 5 组、删组保留顺序；重复/不完整防提交；PUT 完整载荷后重取', async () => {
    installServer(fiveByFiveConfig());
    renderPage();
    await openDetail('need-many', '草稿');
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());
    expect(screen.getByTestId('assignments-empty')).toBeInTheDocument();
    expect(screen.getByTestId('submit-needs-assignments')).toBeInTheDocument();
    expect(screen.queryByTestId('submit-application')).toBeNull();

    fireEvent.click(screen.getByTestId('assignments-add'));
    let selects = screen.getAllByLabelText(/^配送资源 \d+$/);
    expect(selects).toHaveLength(1);
    expect(within(selects[0]).queryByRole('option', { name: '停用资源' })).toBeNull();
    expect(within(selects[0]).queryByRole('option', { name: /停用/ })).toBeNull();
    fireEvent.click(screen.getByTestId('assignments-save'));
    expect(screen.getByTestId('assignments-error')).toHaveTextContent('请为每一组选择配送资源和配送员');
    expect(api.put).not.toHaveBeenCalled();

    setValue(screen.getByLabelText('配送资源 1'), 'res-1');
    setValue(screen.getByLabelText('配送员 1'), 'w-1');
    fireEvent.click(screen.getByTestId('assignments-add'));
    setValue(screen.getByLabelText('配送资源 2'), 'res-1');
    setValue(screen.getByLabelText('配送员 2'), 'w-1');
    expect(screen.getByTestId('assignments-duplicate-hint')).toHaveTextContent('存在重复');
    fireEvent.click(screen.getByTestId('assignments-save'));
    expect(screen.getByTestId('assignments-error')).toHaveTextContent('存在重复的配送资源与配送员组合');
    expect(api.put).not.toHaveBeenCalled();

    setValue(screen.getByLabelText('配送资源 2'), 'res-2');
    setValue(screen.getByLabelText('配送员 2'), 'w-2');
    for (const index of [3, 4, 5]) {
      fireEvent.click(screen.getByTestId('assignments-add'));
      setValue(screen.getByLabelText(`配送资源 ${index}`), `res-${index}`);
      setValue(screen.getByLabelText(`配送员 ${index}`), `w-${index}`);
    }
    expect(screen.getAllByTestId(/^assignment-row-/)).toHaveLength(5);
    expect(screen.queryByTestId('assignments-duplicate-hint')).toBeNull();

    fireEvent.click(screen.getByLabelText('删除第 2 组安排'));
    expect(screen.getAllByTestId(/^assignment-row-/)).toHaveLength(4);
    expect(screen.getByLabelText('配送资源 2').value).toBe('res-3');
    expect(screen.getByLabelText('配送员 2').value).toBe('w-3');
    expect(screen.getByLabelText('配送资源 4').value).toBe('res-5');
    expect(screen.getByLabelText('配送员 4').value).toBe('w-5');

    fireEvent.click(screen.getByTestId('assignments-add'));
    setValue(screen.getByLabelText('配送资源 5'), 'res-2');
    setValue(screen.getByLabelText('配送员 5'), 'w-2');
    const detailGetsBeforeSave = callsTo('GET', '/daily-needs/need-many').length;
    fireEvent.click(screen.getByTestId('assignments-save'));
    fireEvent.click(screen.getByTestId('assignments-save'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-many').length).toBeGreaterThan(detailGetsBeforeSave);
      expect(screen.getByTestId('detail-success')).toHaveTextContent('资源安排已保存');
      expect(screen.getAllByTestId(/^assignment-row-/)).toHaveLength(5);
    });
    const puts = callsTo('PUT', '/daily-needs/need-many/assignments');
    expect(puts).toHaveLength(1);
    const expectedPairs = [
      ['res-1', 'w-1'],
      ['res-3', 'w-3'],
      ['res-4', 'w-4'],
      ['res-5', 'w-5'],
      ['res-2', 'w-2'],
    ];
    expect(puts[0].body).toEqual({
      assignments: expectedPairs.map(([resource_id, worker_id]) => ({ resource_id, worker_id })),
    });
    expect(server.state.needs[0].assignments.map((item) => [item.resource_id, item.worker_id]))
      .toEqual(expectedPairs);
    expect(screen.getByTestId('submit-application')).toBeInTheDocument();
    expect(screen.getByLabelText('配送资源 5').value).toBe('res-2');
    expect(screen.getByLabelText('配送员 5').value).toBe('w-2');
    expect(server.state.needs[0].application_status).toBe('DRAFT');
  });

  it('停用项不可选且当前停用安排不被静默丢弃；无可用资料时禁用添加并阻止保存', async () => {
    installServer({
      resources: [makeResource('res-1', '叉车A'), makeResource('res-off', '停用叉车', false)],
      workers: [makeWorker('w-1', '张三'), makeWorker('w-2', '李四')],
      needs: [makeNeed('need-inactive', {
        assignments: [
          { resource_id: 'res-off', worker_id: 'w-1', resource_name: '停用叉车', worker_name: '张三' },
        ],
      })],
    });
    renderPage();
    await openDetail('need-inactive', '草稿');
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());
    expect(screen.getByTestId('assignments-unavailable-hint')).toHaveTextContent('已停用');
    const stoppedSelect = screen.getByLabelText('配送资源 1');
    expect(stoppedSelect.value).toBe('res-off');
    expect(within(stoppedSelect).getByRole('option', { name: /停用叉车/ })).toBeDisabled();
    expect(within(stoppedSelect).queryByRole('option', { name: /^停用叉车$/ })).toBeNull();

    fireEvent.click(screen.getByTestId('assignments-save'));
    expect(screen.getByTestId('assignments-error')).toHaveTextContent('已停用、已删除或不可用');
    expect(api.put).not.toHaveBeenCalled();
    expect(screen.getAllByTestId(/^assignment-row-/)).toHaveLength(1);
    expect(screen.getByLabelText('配送资源 1').value).toBe('res-off');

    fireEvent.click(screen.getByTestId('assignments-add'));
    expect(within(screen.getByLabelText('配送资源 2')).queryByRole('option', { name: /停用/ })).toBeNull();
    fireEvent.click(screen.getByLabelText('删除第 2 组安排'));
    setValue(screen.getByLabelText('配送资源 1'), 'res-1');
    expect(screen.queryByTestId('assignments-unavailable-hint')).toBeNull();
    fireEvent.click(screen.getByTestId('assignments-save'));
    await waitFor(() => {
      expect(server.state.needs[0].assignments[0].resource_id).toBe('res-1');
    });
    expect(callsTo('PUT', '/daily-needs/need-inactive/assignments').at(-1).body).toEqual({
      assignments: [{ resource_id: 'res-1', worker_id: 'w-1' }],
    });

    cleanup();
    installServer({
      resources: [makeResource('res-off-only', '唯一资源已停用', false)],
      workers: [makeWorker('w-1', '张三')],
      needs: [makeNeed('need-no-options', { assignments: [] })],
    });
    renderPage();
    await openDetail('need-no-options', '草稿');
    await screen.findByTestId('assignments-no-options');
    expect(screen.getByTestId('assignments-no-options')).toHaveTextContent('没有可选的启用配送资源和配送员');
    expect(screen.getByTestId('assignments-add')).toBeDisabled();
    fireEvent.click(screen.getByTestId('assignments-save'));
    expect(screen.getByTestId('assignments-error')).toHaveTextContent('至少保留一组配送资源与配送员安排');
    expect(api.put).not.toHaveBeenCalled();
  });

  it('资源安排 422 保留已编辑选择可重试，成功后按服务端重取', async () => {
    installServer();
    renderPage();
    await openDetail('need-draft', '草稿');
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());
    const detailGetsBefore = callsTo('GET', '/daily-needs/need-draft').length;
    setValue(screen.getByLabelText('配送员 1'), 'worker-2');
    server.fault('PUT', `${DAILY}/need-draft/assignments`, { status: 422 });
    fireEvent.click(screen.getByTestId('assignments-save'));
    await waitFor(() => {
      expect(screen.getByTestId('assignments-error')).toHaveTextContent('填写内容未通过校验');
    });
    expect(screen.getByTestId('assignments-error')).not.toHaveTextContent('SECRET_BACKEND_ERROR');
    expect(screen.getByLabelText('配送员 1').value).toBe('worker-2');
    expect(server.state.needs.find((item) => item.id === 'need-draft').assignments[0].worker_id)
      .toBe('worker-1');
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(1);
    expect(screen.getByTestId('submit-application')).toBeDisabled();
    expect(screen.getByTestId('submit-unsaved-hint')).toHaveTextContent('资源安排有未保存的修改');

    fireEvent.click(screen.getByTestId('assignments-save'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-draft').length).toBeGreaterThan(detailGetsBefore);
      expect(server.state.needs.find((item) => item.id === 'need-draft').assignments[0].worker_id)
        .toBe('worker-2');
      expect(screen.getByLabelText('配送员 1').value).toBe('worker-2');
    });
    await waitFor(() => expect(screen.getByTestId('submit-application')).toBeEnabled());
    expect(screen.queryByTestId('submit-unsaved-hint')).toBeNull();
    const puts = callsTo('PUT', '/daily-needs/need-draft/assignments');
    expect(puts).toHaveLength(2);
    expect(puts.every((call) => (
      call.body.assignments.length === 1
      && call.body.assignments[0].resource_id === 'res-1'
      && call.body.assignments[0].worker_id === 'worker-2'
    ))).toBe(true);
    expect(screen.queryByTestId('assignments-error')).toBeNull();
  });

  it('资源安排 409：放弃本地未保存值，重取服务端 PENDING 并锁定', async () => {
    installServer();
    renderPage();
    await openDetail('need-draft', '草稿');
    await waitFor(() => expect(screen.getByTestId('assignments-add')).toBeEnabled());
    const detailGetsBefore = callsTo('GET', '/daily-needs/need-draft').length;
    setValue(screen.getByLabelText('配送员 1'), 'worker-2');
    const stored = server.state.needs.find((item) => item.id === 'need-draft');
    stored.application_status = 'PENDING';
    stored.version += 1;
    fireEvent.click(screen.getByTestId('assignments-save'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-draft').length).toBeGreaterThan(detailGetsBefore);
      expect(screen.getByTestId('detail-status')).toHaveTextContent('待审批');
      expect(screen.getByTestId('detail-action-error')).toHaveTextContent('数据状态已变化');
    });
    expect(screen.getByTestId('detail-locked')).toHaveTextContent('待审批：内容与资源安排已锁定');
    expect(screen.queryByTestId('assignments-editor')).toBeNull();
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车A × 张三');
    expect(stored.assignments[0].worker_id).toBe('worker-1');
    expect(callsTo('PUT', '/daily-needs/need-draft/assignments')).toHaveLength(1);
    expect(screen.queryByTestId('detail-success')).toBeNull();
  });

  it('现场状态只发五字段；无效时间拦截；成功后重取详情和历史且不改审批/安排，历史只读并转义', async () => {
    const created = {
      id: 'hist-created',
      type: 'CREATED',
      actor_id: 1,
      actor_name: '创建人',
      at: '2026-12-28T01:00:00+08:00',
      from_status: null,
      to_status: 'DRAFT',
      changes: { ship_no: { from: null, to: 'SHIP-APPROVED' } },
    };
    installServer({ history: { 'need-approved': [created] } });
    renderPage();
    await openDetail('need-approved', '已同意');
    await screen.findByTestId('history-list');
    expect(screen.getByTestId('site-status-form')).toBeInTheDocument();
    expect(screen.getAllByLabelText(/^(工单状态|现场状态|确认状态|确认人|完成时间)$/)).toHaveLength(5);
    const before = clone(server.state.needs.find((item) => item.id === 'need-approved'));
    const detailGetsBefore = callsTo('GET', '/daily-needs/need-approved').length;
    const historyGetsBefore = callsTo('GET', '/daily-needs/need-approved/history').length;

    setValue('daily-need-site-completed_at', '2026-12-28 12:30');
    fireEvent.click(screen.getByTestId('site-status-save'));
    expect(screen.getByTestId('site-status-error')).toHaveTextContent('带时区的 ISO-8601');
    expect(api.patch).not.toHaveBeenCalled();

    const xss = '完工 <img src=x onerror=alert(1)>';
    setValue('daily-need-site-work_order_status', xss);
    setValue('daily-need-site-arrival_status', ' 已到货 ');
    setValue('daily-need-site-confirmation_status', '');
    setValue('daily-need-site-confirmed_by', '');
    setValue('daily-need-site-completed_at', '2026-12-28T12:30:00+08:00');
    fireEvent.click(screen.getByTestId('site-status-save'));
    fireEvent.click(screen.getByTestId('site-status-save'));
    await waitFor(() => {
      expect(callsTo('GET', '/daily-needs/need-approved').length).toBeGreaterThan(detailGetsBefore);
      expect(callsTo('GET', '/daily-needs/need-approved/history').length).toBeGreaterThan(historyGetsBefore);
      expect(screen.getByTestId('detail-content')).toHaveTextContent(xss);
      expect(screen.getByTestId('history-list')).toHaveTextContent('修改现场状态');
    });
    const patches = callsTo('PATCH', '/daily-needs/need-approved/site-status');
    expect(patches).toHaveLength(1);
    expect(Object.keys(patches[0].body).sort()).toEqual([...DAILY_SITE_FIELDS].sort());
    expect(patches[0].body).toEqual({
      work_order_status: xss,
      arrival_status: '已到货',
      confirmation_status: null,
      confirmed_by: null,
      completed_at: '2026-12-28T12:30:00+08:00',
    });
    const after = server.state.needs.find((item) => item.id === 'need-approved');
    expect(after.application_status).toBe('APPROVED');
    expect(after.assignments).toEqual(before.assignments);
    expect(after.decided_by).toBe(before.decided_by);
    expect(after.decision_note).toBe(before.decision_note);
    expect(screen.getByTestId('detail-status')).toHaveTextContent('已同意');
    expect(screen.getByTestId('detail-success')).toHaveTextContent('现场状态已保存');
    expect(screen.getByTestId('assignments-summary')).toHaveTextContent('叉车A × 李四');

    const history = screen.getByTestId('history-list');
    expect(history.children).toHaveLength(2);
    expect(history.children[0]).toHaveTextContent('创建日需');
    expect(history.children[0]).toHaveTextContent('创建人');
    expect(history.children[1]).toHaveTextContent('修改现场状态');
    expect(history.children[1]).toHaveTextContent('ADMIN');
    expect(history.children[1]).toHaveTextContent(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    expect(history.children[1]).toHaveTextContent(xss);
    expect(within(history).queryByRole('button')).toBeNull();
    expect(within(history).queryByRole('textbox')).toBeNull();
    expect(document.querySelector('.daily-need-history img')).toBeNull();
    expect(screen.queryByRole('button', { name: /删除.*历史/ })).toBeNull();
  });

  it('历史加载失败本地提示可重试；空历史与只读展示可读', async () => {
    installServer();
    server.fault('GET', `${DAILY}/need-draft/history`, { status: 500 });
    renderPage();
    await openDetail('need-draft', '草稿');
    const alert = await screen.findByTestId('history-error');
    expect(alert).toHaveTextContent('操作失败，请稍后重试');
    expect(alert).not.toHaveTextContent('SECRET');
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await screen.findByTestId('history-empty');
    expect(screen.getByTestId('history-empty')).toHaveTextContent('暂无操作历史');
    expect(callsTo('GET', '/daily-needs/need-draft/history')).toHaveLength(2);
    const historySection = screen.getByTestId('history-empty').closest('section');
    expect(within(historySection).queryAllByRole('button')).toHaveLength(0);
    expect(within(historySection).queryByRole('textbox')).toBeNull();
    expect(screen.getByTestId('detail-status')).toHaveTextContent('草稿');
  });

  it('英文界面同步标题、Tab、状态、筛选与基础资料文案', async () => {
    await changeLocale('en');
    installServer();
    renderPage();
    await screen.findByTestId('daily-needs-table');
    expect(screen.getByRole('heading', { name: 'Daily Needs' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Daily Needs' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Delivery resources' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Delivery workers' })).toBeInTheDocument();
    expect(screen.getByTestId('daily-needs-new')).toHaveTextContent('Manual entry');
    expect(screen.getByTestId('daily-need-row-need-pending')).toHaveTextContent('Pending approval');
    expect(screen.getByTestId('daily-need-row-need-approved')).toHaveTextContent('Approved');
    expect(screen.getByTestId('daily-needs-filter-status-button')).toHaveTextContent('Application status');
    expect(screen.getByTestId('daily-needs-filter-ship-no-button')).toHaveTextContent('Project no.');
    expect(screen.getByTestId('daily-needs-filter-pallet-no-button')).toHaveTextContent('Pallet no.');
    expect(screen.getByTestId('daily-needs-filter-clear')).toHaveTextContent('Clear filters');
    expect(i18n.t('shipyardPrewarehouse.home.quick.dailyNeeds')).toBe('Daily Needs');
    fireEvent.click(screen.getByRole('tab', { name: 'Delivery resources' }));
    await screen.findByTestId('masters-list');
    expect(screen.getByRole('heading', { name: 'Delivery resources' })).toBeInTheDocument();
    expect(screen.getByTestId('masters-new')).toHaveTextContent('New');
    expect(screen.getByTestId('masters-include-inactive').closest('label')).toHaveTextContent('Include inactive records');
  });
});

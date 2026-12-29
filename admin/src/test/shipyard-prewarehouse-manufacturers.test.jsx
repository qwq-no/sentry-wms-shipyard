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
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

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

const runtime = vi.hoisted(() => ({ user: { role: 'ADMIN' } }));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: runtime.user }),
}));

import { changeLocale } from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardManufacturers from '../pages/ShipyardManufacturers.jsx';
import { formatDateTime } from '../utils/shipyardDisplay.js';
import {
  PREWAREHOUSE_MANUFACTURERS_PATH,
  canReadManufacturers,
  canWriteManufacturers,
  validateManufacturerList,
  validateManufacturerValues,
} from '../utils/prewarehouseManufacturers.js';

const PATH = PREWAREHOUSE_MANUFACTURERS_PATH;
const ROUTE = '/shipyard-prewarehouse/manufacturers';
const LOAD_ERROR_TEXT = '厂家档案加载失败，请点击「重试」再试。';
const AUTH_ERROR_TEXT = '登录状态已失效，请重新登录后再试。';
const PERMISSION_ERROR_TEXT = '当前账号没有查看厂家档案的权限。';
const SAVE_ERROR_TEXT = '保存失败，请点击「保存」重试。';
const NAME_EXISTS_TEXT = '厂家名称已存在。';
const SERVER_TEXT = 'SHOULD-NOT-BE-DISPLAYED';

function makeItem(id, overrides = {}) {
  return {
    manufacturer_id: id,
    name: `厂家-${id}`,
    contact_name: `联系人-${id}`,
    phone: '021-55550000',
    address: '上海市浦东新区',
    is_active: true,
    created_at: '2026-12-29T09:00:00+08:00',
    updated_at: '2026-12-29T10:30:00+08:00',
    ...overrides,
  };
}

function jsonResponse(payload, { ok = true, status = 200 } = {}) {
  return { ok, status, json: () => Promise.resolve(payload) };
}

function errorResponse(status, body) {
  return jsonResponse(body ?? { error: 'x', message: SERVER_TEXT }, { ok: false, status });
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

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// Faithful in-memory B221 fake: filters/sorts like the contract so the page's
// list, include_inactive and q wiring is exercised end to end.
function installServer(options = {}) {
  const state = {
    items: (options.items || []).map((item) => ({ ...item })),
    gets: [],
    posts: [],
    patches: [],
  };
  let nextId = 1;

  api.get.mockImplementation((path, opts = {}) => {
    const url = new URL(path, 'http://localhost');
    const meta = { path, url, opts };
    state.gets.push(meta);
    if (options.onGet) {
      const custom = options.onGet({ ...meta, state });
      if (custom !== undefined) return Promise.resolve(custom);
    }
    if (url.pathname !== PATH) return Promise.resolve(errorResponse(404));
    const includeInactive = url.searchParams.get('include_inactive') === '1';
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const items = state.items
      .filter((item) => includeInactive || item.is_active)
      .filter((item) => !q || [item.name, item.contact_name, item.phone, item.address]
        .some((value) => typeof value === 'string' && value.toLowerCase().includes(q)))
      .sort((left, right) => {
        if (left.is_active !== right.is_active) return left.is_active ? -1 : 1;
        const a = left.name.toLowerCase();
        const b = right.name.toLowerCase();
        if (a !== b) return a < b ? -1 : 1;
        if (left.manufacturer_id === right.manufacturer_id) return 0;
        return left.manufacturer_id < right.manufacturer_id ? -1 : 1;
      });
    return Promise.resolve(jsonResponse({ items, total: items.length }));
  });

  api.post.mockImplementation((path, body) => {
    state.posts.push({ path, body });
    if (options.onPost) {
      const custom = options.onPost({ path, body, state });
      if (custom !== undefined) return Promise.resolve(custom);
    }
    if (path !== PATH) return Promise.resolve(errorResponse(404));
    const created = makeItem(`created-${nextId}`, {
      ...(body || {}),
      name: (body?.name ?? '').trim(),
      contact_name: body?.contact_name ?? null,
      phone: body?.phone ?? null,
      address: body?.address ?? null,
      is_active: body?.is_active !== false,
      updated_at: '2026-12-29T11:00:00+08:00',
    });
    nextId += 1;
    state.items.push(created);
    return Promise.resolve(jsonResponse(created, { status: 201 }));
  });

  api.patch.mockImplementation((path, body) => {
    state.patches.push({ path, body });
    if (options.onPatch) {
      const custom = options.onPatch({ path, body, state });
      if (custom !== undefined) return Promise.resolve(custom);
    }
    if (!path.startsWith(`${PATH}/`)) return Promise.resolve(errorResponse(404));
    const id = decodeURIComponent(path.slice(PATH.length + 1));
    const index = state.items.findIndex((item) => item.manufacturer_id === id);
    if (index < 0) {
      return Promise.resolve(errorResponse(404, { error: 'prewarehouse_manufacturer_not_found' }));
    }
    const updated = {
      ...state.items[index],
      ...(body || {}),
      updated_at: '2026-12-29T12:00:00+08:00',
    };
    state.items[index] = updated;
    return Promise.resolve(jsonResponse(updated));
  });

  return state;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[ROUTE]}>
      <ShipyardManufacturers />
    </MemoryRouter>,
  );
}

function field(fieldName) {
  return screen.getByTestId(`manufacturers-field-${fieldName}`);
}

function fill(fieldName, value) {
  fireEvent.change(field(fieldName), { target: { value } });
}

function clickSave() {
  fireEvent.click(screen.getByTestId('manufacturers-save'));
}

async function openCreate() {
  fireEvent.click(screen.getByTestId('manufacturers-create'));
  await screen.findByRole('dialog');
}

async function openEdit(id) {
  fireEvent.click(screen.getByTestId(`manufacturer-edit-${id}`));
  await screen.findByRole('dialog');
}

function resetApi() {
  for (const mock of Object.values(api)) mock.mockReset();
}

beforeEach(() => {
  runtime.user = { role: 'ADMIN' };
  resetApi();
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await changeLocale('zh-CN');
});

describe('F222 厂家档案：列表、搜索、停用与状态', () => {
  test('默认只启用：GET 不带 include_inactive/q、no-store+signal；字段/状态/更新时间/操作列与总数展示，无删除', async () => {
    const state = installServer({
      items: [
        makeItem('id-b', {
          name: 'beta',
          contact_name: null,
          phone: null,
          address: null,
        }),
        makeItem('id-a', { name: 'Alpha' }),
        makeItem('id-c', { name: '停用厂家', is_active: false }),
      ],
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    expect(state.gets).toHaveLength(1);
    expect(state.gets[0].path).toBe(PATH);
    expect(state.gets[0].opts).toMatchObject({ cache: 'no-store' });
    expect(state.gets[0].opts.signal).toBeInstanceOf(AbortSignal);

    const table = screen.getByTestId('manufacturers-table');
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(within(rows[1]).getByTestId('manufacturer-name-id-a')).toHaveTextContent('Alpha');
    expect(rows[1]).toHaveTextContent('联系人-id-a');
    expect(rows[1]).toHaveTextContent('021-55550000');
    expect(rows[1]).toHaveTextContent('上海市浦东新区');
    expect(screen.getByTestId('manufacturer-status-id-a')).toHaveTextContent('启用');
    expect(screen.getByTestId('manufacturer-updated-id-a'))
      .toHaveTextContent(formatDateTime('2026-12-29T10:30:00+08:00'));
    expect(screen.getByTestId('manufacturer-edit-id-a')).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent('beta');
    expect(within(rows[2]).getAllByText('—')).toHaveLength(3);
    expect(screen.queryByText('停用厂家')).toBeNull();
    expect(screen.queryByRole('button', { name: /删除/ })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: '删除' })).toBeNull();

    expect(screen.getByTestId('manufacturers-total')).toHaveTextContent('共 2 个厂家');
    expect(screen.getByTestId('manufacturers-create')).toHaveTextContent('新增厂家');
    expect(screen.getByTestId('manufacturers-refresh')).toBeEnabled();
    expect(screen.getByTestId('manufacturers-search-clear')).toBeDisabled();
    expect(screen.getByTestId('manufacturers-description')).toHaveTextContent('厂家名称唯一');
    expect(screen.getByTestId('manufacturers-description')).toHaveTextContent('停用不删除');
    expect(api.post).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.delete).not.toHaveBeenCalled();
  });

  test('显示停用：勾选带 include_inactive=1 并标出停用；取消后回到只启用', async () => {
    const state = installServer({
      items: [
        makeItem('a', { name: 'Alpha' }),
        makeItem('b', { name: 'Zeta', is_active: false }),
      ],
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');
    expect(screen.queryByText('Zeta')).toBeNull();

    fireEvent.click(screen.getByTestId('manufacturers-include-inactive'));
    await waitFor(() => expect(screen.getByTestId('manufacturers-table')).toHaveTextContent('Zeta'));
    expect(state.gets).toHaveLength(2);
    expect(state.gets[1].url.searchParams.get('include_inactive')).toBe('1');
    expect(screen.getByTestId('manufacturer-status-b')).toHaveTextContent('停用');
    expect(screen.getByTestId('manufacturer-status-a')).toHaveTextContent('启用');

    fireEvent.click(screen.getByTestId('manufacturers-include-inactive'));
    await waitFor(() => expect(screen.getByTestId('manufacturers-table'))
      .not.toHaveTextContent('Zeta'));
    expect(state.gets).toHaveLength(3);
    expect(state.gets[2].url.searchParams.has('include_inactive')).toBe(false);
  });

  test('搜索：输入草稿不请求；按钮/Enter 应用 trim 后的 q；相同关键词不重发；空白恢复全量；清除；空结果提示', async () => {
    const state = installServer({
      items: [
        makeItem('a', {
          name: 'Alpha',
          contact_name: '张三',
          phone: '13800000001',
          address: '上海',
        }),
        makeItem('b', {
          name: 'Beta',
          contact_name: '李四',
          phone: '13900000002',
          address: '北京',
        }),
      ],
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');
    const input = screen.getByTestId('manufacturers-search-input');

    fireEvent.change(input, { target: { value: ' 贝塔 ' } });
    await flush();
    expect(state.gets).toHaveLength(1);

    fireEvent.click(screen.getByTestId('manufacturers-search-submit'));
    await screen.findByTestId('manufacturers-empty');
    expect(state.gets).toHaveLength(2);
    expect(state.gets[1].url.searchParams.get('q')).toBe('贝塔');
    expect(screen.getByTestId('manufacturers-empty')).toHaveTextContent('没有符合条件的厂家。');
    expect(screen.getByTestId('manufacturers-search-clear')).toBeEnabled();

    fireEvent.click(screen.getByTestId('manufacturers-search-submit'));
    await flush();
    expect(state.gets).toHaveLength(2);

    fireEvent.change(input, { target: { value: '李四' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('manufacturers-table')).toHaveTextContent('Beta'));
    expect(state.gets).toHaveLength(3);
    expect(state.gets[2].url.searchParams.get('q')).toBe('李四');
    expect(screen.getByTestId('manufacturers-table')).not.toHaveTextContent('Alpha');

    fireEvent.click(screen.getByTestId('manufacturers-search-clear'));
    await waitFor(() => expect(screen.getByTestId('manufacturers-table')).toHaveTextContent('Alpha'));
    expect(state.gets).toHaveLength(4);
    expect(state.gets[3].url.searchParams.has('q')).toBe(false);
    expect(input).toHaveValue('');

    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('manufacturers-search-submit'));
    await flush();
    expect(state.gets).toHaveLength(4);
  });

  test('空态/加载中/失败区分：加载不显示假数据；本地文案+手动重试不自动重发；401/403 本地权限文案；畸形响应按失败', async () => {
    let state = installServer({ items: [] });
    let view = renderPage();
    await screen.findByTestId('manufacturers-empty');
    expect(screen.getByTestId('manufacturers-empty')).toHaveTextContent('暂无厂家档案。');
    expect(screen.queryByTestId('manufacturers-table')).toBeNull();
    view.unmount();

    resetApi();
    const pending = deferred();
    state = installServer({ onGet: () => pending.promise });
    view = renderPage();
    await screen.findByTestId('manufacturers-loading');
    expect(screen.getByTestId('manufacturers-loading')).toHaveTextContent('正在加载厂家档案…');
    expect(screen.queryByTestId('manufacturers-table')).toBeNull();
    await act(async () => {
      pending.resolve(jsonResponse({ items: [makeItem('a')], total: 1 }));
    });
    await screen.findByTestId('manufacturers-table');
    expect(screen.getByTestId('manufacturer-name-a')).toBeInTheDocument();
    view.unmount();

    resetApi();
    state = installServer({
      items: [makeItem('a')],
      onGet: ({ state: serverState }) => (serverState.gets.length === 1
        ? errorResponse(500, { error: 'internal', message: SERVER_TEXT })
        : undefined),
    });
    view = renderPage();
    await screen.findByTestId('manufacturers-load-error');
    expect(screen.getByTestId('manufacturers-load-error')).toHaveTextContent(LOAD_ERROR_TEXT);
    expect(screen.getByTestId('manufacturers-load-error')).not.toHaveTextContent(SERVER_TEXT);
    expect(screen.queryByTestId('manufacturers-table')).toBeNull();
    await flush();
    await flush();
    expect(state.gets).toHaveLength(1);

    fireEvent.click(screen.getByTestId('manufacturers-retry'));
    await screen.findByTestId('manufacturers-table');
    expect(screen.getByTestId('manufacturer-name-a')).toBeInTheDocument();
    expect(state.gets).toHaveLength(2);
    view.unmount();

    for (const [status, text] of [
      [401, AUTH_ERROR_TEXT],
      [403, PERMISSION_ERROR_TEXT],
    ]) {
      resetApi();
      installServer({
        onGet: () => errorResponse(status, { error: 'denied', message: SERVER_TEXT }),
      });
      view = renderPage();
      await screen.findByTestId('manufacturers-load-error');
      expect(screen.getByTestId('manufacturers-load-error')).toHaveTextContent(text);
      expect(screen.getByTestId('manufacturers-load-error')).not.toHaveTextContent(SERVER_TEXT);
      view.unmount();
    }

    const malformed = [
      null,
      [],
      { items: [] },
      { items: [], total: 1 },
      { items: [{ ...makeItem('a'), name: '' }], total: 1 },
      { items: [{ ...makeItem('a'), is_active: 'true' }], total: 1 },
      { items: [{ ...makeItem('a'), contact_name: 5 }], total: 1 },
      { items: [{ ...makeItem('a'), updated_at: 'not-a-date' }], total: 1 },
      { items: [makeItem('a'), makeItem('a')], total: 2 },
    ];
    for (const payload of malformed) {
      resetApi();
      installServer({ onGet: () => jsonResponse(payload) });
      view = renderPage();
      await screen.findByTestId('manufacturers-load-error');
      expect(screen.getByTestId('manufacturers-load-error')).toHaveTextContent(LOAD_ERROR_TEXT);
      expect(screen.queryByTestId('manufacturers-table')).toBeNull();
      view.unmount();
    }

    resetApi();
    installServer({
      onGet: () => ({
        ok: true,
        status: 200,
        json: () => Promise.reject(new Error('invalid json')),
      }),
    });
    view = renderPage();
    await screen.findByTestId('manufacturers-load-error');
    expect(screen.getByTestId('manufacturers-load-error')).toHaveTextContent(LOAD_ERROR_TEXT);
    view.unmount();
  });
});

describe('F232 厂家档案经典列筛选与主表精简', () => {
  test('地址移入名称列 tooltip/详情，状态列多选只筛当前页已加载数据', async () => {
    installServer({
      items: [
        makeItem('active-a', { name: '启用厂家', address: '上海市浦东新区张江路' }),
        makeItem('off-b', { name: '停用厂家', is_active: false, address: null }),
      ],
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    const headers = screen.getAllByRole('columnheader').map((node) => node.textContent);
    expect(headers).toEqual(['厂家名称', '联系人', '电话', '状态', '更新时间', '操作']);
    const address = screen.getByTestId('manufacturer-address-active-a');
    expect(address).toHaveTextContent('上海市浦东新区张江路');
    expect(address).toHaveAttribute('title', '上海市浦东新区张江路');

    fireEvent.click(screen.getByTestId('manufacturers-include-inactive'));
    await screen.findByTestId('manufacturer-name-off-b');
    fireEvent.click(screen.getByTestId('manufacturers-filter-status-button'));
    fireEvent.click(screen.getByTestId('manufacturers-filter-status-option-inactive'));
    expect(screen.getByTestId('manufacturer-name-off-b')).toBeInTheDocument();
    expect(screen.queryByTestId('manufacturer-name-active-a')).toBeNull();

    fireEvent.click(screen.getByTestId('manufacturers-filter-status-clear'));
    expect(screen.getByTestId('manufacturer-name-active-a')).toBeInTheDocument();
    expect(screen.getByTestId('manufacturer-name-off-b')).toBeInTheDocument();
  });
});

describe('F222 厂家档案：写角色门控', () => {
  test('写角色（ADMIN/SHIPYARD_MANAGER）显示新增/编辑；只读角色可看但无写入口且不发写请求；无页面权不请求并提示', async () => {
    for (const role of ['ADMIN', 'SHIPYARD_MANAGER']) {
      resetApi();
      runtime.user = role === 'ADMIN' ? { role } : { role, allowed_pages: ['shipyard-settings'] };
      installServer({
        items: [makeItem('a'), makeItem('b', { is_active: false })],
      });
      let view = renderPage();
      await screen.findByTestId('manufacturers-table');
      expect(screen.getByTestId('manufacturers-create')).toBeInTheDocument();
      expect(screen.getByTestId('manufacturer-edit-a')).toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: '操作' })).toBeInTheDocument();
      view.unmount();
    }

    for (const role of ['VIEWER', 'RECEIVER', 'OUTBOUND', 'USER']) {
      resetApi();
      runtime.user = { role, allowed_pages: ['shipyard-settings'] };
      installServer({ items: [makeItem('a')] });
      const view = renderPage();
      await screen.findByTestId('manufacturers-table');
      expect(screen.getByTestId('manufacturer-name-a')).toBeInTheDocument();
      expect(screen.queryByTestId('manufacturers-create')).toBeNull();
      expect(screen.queryByTestId('manufacturer-edit-a')).toBeNull();
      expect(screen.queryByRole('columnheader', { name: '操作' })).toBeNull();
      expect(api.post).not.toHaveBeenCalled();
      expect(api.patch).not.toHaveBeenCalled();
      view.unmount();
    }

    resetApi();
    runtime.user = { role: 'VIEWER', allowed_pages: ['inbound', 'shipyard-outbound'] };
    installServer({ items: [makeItem('a')] });
    const view = renderPage();
    expect(screen.getByTestId('manufacturers-no-access')).toBeInTheDocument();
    expect(screen.getByTestId('manufacturers-no-access'))
      .toHaveTextContent('当前账号没有厂家档案页面权限');
    expect(screen.queryByTestId('manufacturers-table')).toBeNull();
    expect(api.get).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('F222 厂家档案：新增/编辑 Modal', () => {
  test('新增：取消不发请求；本地必填/空白/超长/NUL 校验显示字段错误且不发请求；成功后关闭并重新 GET，提示成功', async () => {
    const state = installServer({ items: [makeItem('a', { name: 'Alpha' })] });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    await openCreate();
    expect(screen.getByRole('dialog')).toHaveAccessibleName('新增厂家');
    expect(field('is_active')).toBeChecked();
    expect(screen.getByTestId('manufacturers-cancel')).toHaveTextContent('取消');
    fireEvent.click(screen.getByTestId('manufacturers-cancel'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();

    await openCreate();
    clickSave();
    expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent('厂家名称不能为空（不能只输入空格）。');
    expect(field('name')).toHaveFocus();
    expect(api.post).not.toHaveBeenCalled();

    fill('name', '   ');
    clickSave();
    expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent('厂家名称不能为空');
    expect(api.post).not.toHaveBeenCalled();

    fill('name', 'N'.repeat(256));
    fill('contact_name', 'C'.repeat(101));
    fill('phone', '1'.repeat(51));
    fill('address', 'A'.repeat(501));
    clickSave();
    expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent('厂家名称不能超过 255 个字符');
    expect(screen.getByTestId('manufacturers-error-contact_name'))
      .toHaveTextContent('联系人不能超过 100 个字符');
    expect(screen.getByTestId('manufacturers-error-phone'))
      .toHaveTextContent('电话不能超过 50 个字符');
    expect(screen.getByTestId('manufacturers-error-address'))
      .toHaveTextContent('地址不能超过 500 个字符');
    expect(field('name')).toHaveFocus();
    expect(api.post).not.toHaveBeenCalled();

    fill('name', 'Bad\u0000Name');
    fill('contact_name', '');
    fill('phone', '');
    fill('address', '');
    clickSave();
    expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent('厂家名称不能包含空字符（NUL）。');
    expect(api.post).not.toHaveBeenCalled();

    fill('name', '  新厂家  ');
    clickSave();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(PATH, { name: '新厂家', is_active: true });
    await waitFor(() => expect(state.gets).toHaveLength(2));
    await screen.findByTestId('manufacturers-table');
    await waitFor(() => expect(screen.getByTestId('manufacturers-table'))
      .toHaveTextContent('新厂家'));
    expect(screen.getByTestId('manufacturers-notice')).toHaveTextContent('厂家已新增。');
  });

  test('新增提交中禁用保存/取消/关闭并防双击；提交全部允许字段（含显式停用）', async () => {
    const pending = deferred();
    const state = installServer({
      items: [],
      onPost: () => pending.promise,
    });
    renderPage();
    await screen.findByTestId('manufacturers-empty');

    await openCreate();
    fill('name', ' 新厂家 ');
    fill('contact_name', ' 王五 ');
    fill('phone', ' 13800000000 ');
    fill('address', ' 苏州 ');
    fireEvent.click(field('is_active'));
    expect(field('is_active')).not.toBeChecked();

    const save = screen.getByTestId('manufacturers-save');
    act(() => {
      save.click();
      save.click();
    });
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith(PATH, {
      name: '新厂家',
      contact_name: '王五',
      phone: '13800000000',
      address: '苏州',
      is_active: false,
    });
    expect(screen.getByTestId('manufacturers-save')).toBeDisabled();
    expect(screen.getByTestId('manufacturers-save')).toHaveTextContent('保存中…');
    expect(screen.getByTestId('manufacturers-cancel')).toBeDisabled();
    expect(screen.getByRole('button', { name: /关闭/ })).toBeDisabled();
    fireEvent.click(screen.getByTestId('manufacturers-save'));
    expect(api.post).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(jsonResponse(makeItem('new', {
        name: '新厂家',
        contact_name: '王五',
        phone: '13800000000',
        address: '苏州',
        is_active: false,
      }), { status: 201 }));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(state.gets).toHaveLength(2));
    expect(screen.getByTestId('manufacturers-notice')).toHaveTextContent('厂家已新增。');
  });

  test('编辑：回填原值，只 PATCH 修改字段（含清空可选字段/停用），成功后关闭并重新 GET', async () => {
    const state = installServer({
      items: [makeItem('a', {
        name: 'Alpha',
        contact_name: '张三',
        phone: '13800000000',
        address: '上海',
        is_active: true,
      })],
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    await openEdit('a');
    expect(screen.getByRole('dialog')).toHaveAccessibleName('编辑厂家');
    expect(field('name')).toHaveValue('Alpha');
    expect(field('contact_name')).toHaveValue('张三');
    expect(field('phone')).toHaveValue('13800000000');
    expect(field('address')).toHaveValue('上海');
    expect(field('is_active')).toBeChecked();

    clickSave();
    expect(api.patch).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state.gets).toHaveLength(1);

    await openEdit('a');
    fill('phone', ' 13900000000 ');
    clickSave();
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(api.patch).toHaveBeenCalledWith(`${PATH}/a`, { phone: '13900000000' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(state.gets).toHaveLength(2));
    await screen.findByTestId('manufacturers-table');
    expect(screen.getByTestId('manufacturer-name-a').closest('tr'))
      .toHaveTextContent('13900000000');
    expect(screen.getByTestId('manufacturers-notice')).toHaveTextContent('厂家已更新。');

    await openEdit('a');
    fill('contact_name', '   ');
    fill('address', '');
    fireEvent.click(field('is_active'));
    clickSave();
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch).toHaveBeenLastCalledWith(`${PATH}/a`, {
      contact_name: null,
      address: null,
      is_active: false,
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(state.gets).toHaveLength(3));
  });

  test('409 NAME_EXISTS 定位名称并保留输入；422 按 field 本地提示；不显示服务端原文，修正后可再保存', async () => {
    const state = installServer({
      items: [makeItem('a', { name: 'Alpha' }), makeItem('b', { name: 'Beta' })],
      onPost: ({ body }) => {
        if (body.name === 'Beta') {
          return errorResponse(409, {
            error: 'prewarehouse_manufacturer_conflict',
            reason: 'NAME_EXISTS',
            message: SERVER_TEXT,
          });
        }
        if (body.phone === 'BADPHONE') {
          return errorResponse(422, {
            error: 'prewarehouse_manufacturer_invalid',
            field: 'phone',
            message: SERVER_TEXT,
          });
        }
        return undefined;
      },
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    await openCreate();
    fill('name', 'Beta');
    clickSave();
    await waitFor(() => expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent(NAME_EXISTS_TEXT));
    expect(field('name')).toHaveFocus();
    expect(field('name')).toHaveValue('Beta');
    expect(screen.getByTestId('manufacturers-form')).not.toHaveTextContent(SERVER_TEXT);
    expect(state.gets).toHaveLength(1);
    expect(api.post).toHaveBeenCalledTimes(1);

    fill('name', 'Gamma');
    fill('phone', 'BADPHONE');
    clickSave();
    await waitFor(() => expect(screen.getByTestId('manufacturers-error-phone'))
      .toHaveTextContent('电话填写不合法，请检查后重试。'));
    expect(field('phone')).toHaveFocus();
    expect(screen.getByTestId('manufacturers-form')).not.toHaveTextContent(SERVER_TEXT);
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(field('phone')).toHaveValue('BADPHONE');

    fill('phone', '13800000000');
    clickSave();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(state.gets).toHaveLength(2));
    expect(api.post).toHaveBeenCalledTimes(3);
    expect(api.post).toHaveBeenLastCalledWith(PATH, {
      name: 'Gamma',
      phone: '13800000000',
      is_active: true,
    });
  });

  test('404 关闭浮窗+本地提示+刷新；401/403 本地权限提示；5xx/网络保留输入且不自动重发，手动再保存同 payload 成功', async () => {
    let failMode = '404';
    const state = installServer({
      items: [makeItem('a', { name: 'Alpha', phone: '13800000000' })],
      onPatch: () => {
        if (failMode === '404') {
          return errorResponse(404, {
            error: 'prewarehouse_manufacturer_not_found',
            message: SERVER_TEXT,
          });
        }
        if (failMode === '401') return errorResponse(401, { message: SERVER_TEXT });
        if (failMode === '403') return errorResponse(403, { message: SERVER_TEXT });
        if (failMode === '500') return errorResponse(500, { message: SERVER_TEXT });
        if (failMode === 'network') return Promise.reject(new Error('offline'));
        return undefined;
      },
    });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    await openEdit('a');
    fill('phone', '13911110000');
    clickSave();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('manufacturers-action-error'))
      .toHaveTextContent('该厂家记录已不存在，已刷新列表。');
    expect(screen.getByTestId('manufacturers-action-error')).not.toHaveTextContent(SERVER_TEXT);
    await waitFor(() => expect(state.gets).toHaveLength(2));
    await screen.findByTestId('manufacturers-table');
    expect(api.patch).toHaveBeenCalledTimes(1);

    failMode = '401';
    await openEdit('a');
    fill('phone', '13911110000');
    clickSave();
    await waitFor(() => expect(screen.getByTestId('manufacturers-form-error'))
      .toHaveTextContent(AUTH_ERROR_TEXT));
    expect(field('phone')).toHaveValue('13911110000');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('manufacturers-form')).not.toHaveTextContent(SERVER_TEXT);

    failMode = '403';
    clickSave();
    await waitFor(() => expect(screen.getByTestId('manufacturers-form-error'))
      .toHaveTextContent('当前账号没有维护厂家档案的权限。'));
    expect(field('phone')).toHaveValue('13911110000');
    expect(api.patch).toHaveBeenCalledTimes(3);

    failMode = '500';
    clickSave();
    await waitFor(() => expect(screen.getByTestId('manufacturers-form-error'))
      .toHaveTextContent(SAVE_ERROR_TEXT));
    await flush();
    await flush();
    expect(api.patch).toHaveBeenCalledTimes(4);
    expect(field('phone')).toHaveValue('13911110000');

    failMode = 'network';
    clickSave();
    await waitFor(() => expect(screen.getByTestId('manufacturers-form-error'))
      .toHaveTextContent(SAVE_ERROR_TEXT));
    await flush();
    await flush();
    expect(api.patch).toHaveBeenCalledTimes(5);
    expect(field('phone')).toHaveValue('13911110000');

    failMode = 'ok';
    clickSave();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(state.gets).toHaveLength(3));
    expect(api.patch).toHaveBeenCalledTimes(6);
    for (const [, body] of api.patch.mock.calls) {
      expect(body).toEqual({ phone: '13911110000' });
    }
    await screen.findByTestId('manufacturers-table');
    expect(screen.getByTestId('manufacturer-name-a').closest('tr'))
      .toHaveTextContent('13911110000');
    expect(screen.getByTestId('manufacturers-notice')).toHaveTextContent('厂家已更新。');
  });
});

describe('F222 厂家档案：取消与迟到隔离', () => {
  test('换关键词取消旧请求，旧响应迟到不覆盖新列表；卸载取消在途请求；加载中不显示旧数据', async () => {
    runtime.user = { role: 'ADMIN' };
    const requests = [];
    const state = installServer({
      items: [makeItem('a', { name: 'Alpha' }), makeItem('b', { name: 'Beta' })],
      onGet: ({ opts }) => {
        const pending = deferred();
        pending.signal = opts.signal;
        requests.push(pending);
        return pending.promise;
      },
    });
    const view = renderPage();
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(state.gets).toHaveLength(1);

    fireEvent.change(screen.getByTestId('manufacturers-search-input'), {
      target: { value: 'Beta' },
    });
    fireEvent.click(screen.getByTestId('manufacturers-search-submit'));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[0].signal.aborted).toBe(true);
    expect(requests[1].signal.aborted).toBe(false);
    expect(screen.getByTestId('manufacturers-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('manufacturers-table')).toBeNull();

    await act(async () => {
      requests[1].resolve(jsonResponse({
        items: [makeItem('b', { name: 'Beta' })],
        total: 1,
      }));
    });
    await screen.findByTestId('manufacturers-table');
    expect(screen.getByTestId('manufacturer-name-b')).toBeInTheDocument();
    expect(screen.queryByTestId('manufacturer-name-a')).toBeNull();

    await act(async () => {
      requests[0].resolve(jsonResponse({
        items: [
          makeItem('a', { name: 'Alpha' }),
          makeItem('b', { name: 'Beta' }),
        ],
        total: 2,
      }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId('manufacturer-name-a')).toBeNull();
    expect(screen.getByTestId('manufacturer-name-b')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('manufacturers-refresh'));
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2].signal.aborted).toBe(false);
    view.unmount();
    expect(requests[2].signal.aborted).toBe(true);
    await act(async () => {
      requests[2].resolve(jsonResponse({ items: [], total: 0 }));
      await Promise.resolve();
    });
  });
});

describe('F222 厂家档案：英文界面', () => {
  test('标题/说明/列头/状态/按钮/表单与校验文案同步', async () => {
    await changeLocale('en');
    runtime.user = { role: 'ADMIN' };
    installServer({ items: [makeItem('a')] });
    renderPage();
    await screen.findByTestId('manufacturers-table');

    expect(screen.getByRole('heading', { level: 1, name: 'Manufacturers' })).toBeInTheDocument();
    expect(screen.getByTestId('manufacturers-description'))
      .toHaveTextContent('Company-wide manufacturer master data');
    const table = screen.getByTestId('manufacturers-table');
    for (const header of ['Manufacturer', 'Contact', 'Phone', 'Status', 'Updated at', 'Actions']) {
      expect(within(table).getByRole('columnheader', { name: header })).toBeInTheDocument();
    }
    expect(within(table).queryByRole('columnheader', { name: 'Address' })).toBeNull();
    expect(screen.getByTestId('manufacturer-status-a')).toHaveTextContent('Active');
    expect(screen.getByTestId('manufacturer-edit-a')).toHaveTextContent('Edit');
    expect(screen.getByTestId('manufacturers-create')).toHaveTextContent('New manufacturer');
    expect(screen.getByTestId('manufacturers-refresh')).toHaveTextContent('Refresh');
    expect(screen.getByTestId('manufacturers-total')).toHaveTextContent('1 manufacturer record(s)');
    expect(screen.getByTestId('manufacturers-search-submit')).toHaveTextContent('Search');
    expect(screen.getByTestId('manufacturers-include-inactive').closest('label'))
      .toHaveTextContent('Show inactive manufacturers');

    await openCreate();
    expect(screen.getByRole('dialog')).toHaveAccessibleName('New manufacturer');
    expect(field('is_active').closest('label')).toHaveTextContent('Active');
    clickSave();
    expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent('Manufacturer name is required');
    fill('name', '  ');
    clickSave();
    expect(screen.getByTestId('manufacturers-error-name'))
      .toHaveTextContent('Manufacturer name is required');
  });
});

describe('F222 工具函数：本地校验、请求体与角色门控', () => {
  test('创建：trim、空可选字段省略、显式停用保留；必填/超长/NUL 报错且无 payload', () => {
    const created = validateManufacturerValues({
      name: '  新厂家  ',
      contact_name: '  张三 ',
      phone: '   ',
      address: '',
      is_active: false,
    });
    expect(created).toEqual({
      ok: true,
      errors: {},
      payload: { name: '新厂家', contact_name: '张三', is_active: false },
      changed: true,
    });

    const missing = validateManufacturerValues({ name: '   ' });
    expect(missing).toEqual({
      ok: false,
      errors: { name: 'required' },
      payload: null,
      changed: false,
    });

    const tooLong = validateManufacturerValues({
      name: 'n'.repeat(256),
      contact_name: 'c'.repeat(101),
      phone: 'p'.repeat(51),
      address: 'a'.repeat(501),
    });
    expect(tooLong.ok).toBe(false);
    expect(tooLong.errors).toEqual({
      name: 'tooLong',
      contact_name: 'tooLong',
      phone: 'tooLong',
      address: 'tooLong',
    });
    expect(tooLong.payload).toBeNull();

    const nul = validateManufacturerValues({
      name: 'ok\u0000bad',
      contact_name: 'x\u0000y',
      phone: '123',
      address: 'addr',
    });
    expect(nul.ok).toBe(false);
    expect(nul.errors).toEqual({ name: 'nul', contact_name: 'nul' });

    const edge = validateManufacturerValues({
      name: 'n'.repeat(255),
      contact_name: 'c'.repeat(100),
      phone: 'p'.repeat(50),
      address: 'a'.repeat(500),
    });
    expect(edge.ok).toBe(true);
  });

  test('编辑：只输出改动字段；清空可选字段发 null；无改动 changed=false', () => {
    const original = makeItem('a', {
      name: 'Alpha',
      contact_name: '张三',
      phone: null,
      address: '上海',
      is_active: true,
    });
    const unchanged = validateManufacturerValues({
      name: ' Alpha ',
      contact_name: '张三',
      phone: '',
      address: '上海',
      is_active: true,
    }, { mode: 'edit', original });
    expect(unchanged).toEqual({
      ok: true,
      errors: {},
      payload: {},
      changed: false,
    });

    const changed = validateManufacturerValues({
      name: 'Alpha',
      contact_name: '   ',
      phone: ' 13800000000 ',
      address: '上海',
      is_active: false,
    }, { mode: 'edit', original });
    expect(changed).toEqual({
      ok: true,
      errors: {},
      payload: { contact_name: null, phone: '13800000000', is_active: false },
      changed: true,
    });

    const renamed = validateManufacturerValues({
      name: ' Alpha 2 ',
      contact_name: '张三',
      phone: '',
      address: '上海',
      is_active: true,
    }, { mode: 'edit', original });
    expect(renamed.payload).toEqual({ name: 'Alpha 2' });

    const invalid = validateManufacturerValues({
      name: '   ',
      contact_name: '张三',
      phone: '',
      address: '上海',
      is_active: true,
    }, { mode: 'edit', original });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toEqual({ name: 'required' });
  });

  test('validateManufacturerList 拒绝畸形响应；canRead/canWrite 角色门控', () => {
    const valid = { items: [makeItem('a')], total: 1 };
    expect(validateManufacturerList(valid)).toBe(valid);
    for (const bad of [
      null,
      {},
      { items: [], total: 0.5 },
      { items: [], total: -1 },
      { items: [makeItem('a')], total: 2 },
      { items: [{ ...makeItem('a'), manufacturer_id: '' }], total: 1 },
      { items: [{ ...makeItem('a'), created_at: 'x' }], total: 1 },
      { items: [{ ...makeItem('a'), address: 1 }], total: 1 },
      { items: [makeItem('a'), { ...makeItem('a') }], total: 2 },
    ]) {
      expect(() => validateManufacturerList(bad)).toThrow();
    }

    expect(canReadManufacturers({ role: 'ADMIN' })).toBe(true);
    expect(canReadManufacturers({ role: 'SHIPYARD_MANAGER', allowed_pages: ['shipyard-settings'] }))
      .toBe(true);
    expect(canReadManufacturers({ role: 'SHIPYARD_MANAGER', allowed_pages: ['inbound'] })).toBe(false);
    expect(canReadManufacturers({ role: 'VIEWER', allowed_pages: ['shipyard-settings'] })).toBe(true);
    expect(canReadManufacturers(null)).toBe(false);

    for (const role of ['ADMIN', 'SHIPYARD_MANAGER']) {
      expect(canWriteManufacturers({ role })).toBe(true);
    }
    for (const role of ['VIEWER', 'RECEIVER', 'OUTBOUND', 'USER']) {
      expect(canWriteManufacturers({ role })).toBe(false);
    }
    expect(canWriteManufacturers(null)).toBe(false);
  });
});

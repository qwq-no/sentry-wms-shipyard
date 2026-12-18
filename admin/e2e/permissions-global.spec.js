import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { ACCOUNTS, loginAs } from './fixtures.js';
import { createApi } from './api.js';

// B89: global login/navigation/permission coverage (A01, A05, A07-A10).
// Like roles.spec.js these cases only read tenant data through the UI; every
// write probe is a permission denial and the fixtures are read back to prove
// nothing changed. run.ps1 restores the database after the run.

const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = process.env.E2E_STATE_DIR
  || path.join(ADMIN_ROOT, '.run', 'e2e-ui');
const ALL_ROLES = ['admin', 'manager', 'outbound', 'viewer', 'receiver'];

function clearCachedSession(role) {
  const cacheFile = path.join(STATE_DIR, `${role}.json`);
  if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile, { force: true });
}

// Force the real login form so role switches never inherit another account's
// cookies or localStorage; matches roles.spec.js.
async function loginFresh(page, role) {
  await page.context().clearCookies();
  clearCachedSession(role);
  await loginAs(page, role);
}

function ticketSnapshots(items) {
  return (items || [])
    .map((row) => ({
      ticket_id: row.ticket_id,
      ticket_no: row.ticket_no,
      status: row.status,
      pallet_count: row.pallet_count,
      tag_suffixes: row.tag_suffixes,
      on_hand_quantity: row.on_hand_quantity,
    }))
    .sort((left, right) => left.ticket_id.localeCompare(right.ticket_id));
}

async function snapshotState(manager) {
  const tickets = await manager.listTickets({});
  const counts = await manager.rawGet(
    '/shipyard/inventory/counts?warehouse_id=1&limit=200&offset=0',
  );
  const orders = await manager.rawGet(
    '/shipyard/outbound/orders?warehouse_id=1&limit=200',
  );
  expect(counts.status).toBe(200);
  expect(orders.status).toBe(200);
  return {
    tickets: ticketSnapshots(tickets.items),
    counts: JSON.stringify(counts.body?.items || []),
    orders: JSON.stringify(orders.body?.orders || []),
  };
}

async function expectNoRawKeys(page) {
  const text = await page.locator('body').innerText();
  expect(text).not.toMatch(
    /\b(?:nav|shipyardInventory|shipyardOutbound|shipyardReports|topbar|common|language|login)\.[A-Za-z0-9_.-]+/,
  );
  expect(text).not.toContain('{{');
  expect(text).not.toContain('}}');
}

async function loadExpectedWarehouses(role) {
  const api = await createApi(role);
  try {
    if (role === 'admin') {
      const response = await api.rawGet('/admin/warehouses?per_page=100');
      expect(response.status).toBe(200);
      return (response.body?.warehouses || []).map((row) => ({
        id: row.warehouse_id,
        code: row.warehouse_code,
      }));
    }
    const meResponse = await api.rawGet('/auth/me');
    expect(meResponse.status).toBe(200);
    const listResponse = await api.rawGet('/warehouses/list');
    expect(listResponse.status).toBe(200);
    const userIdWarehouse = meResponse.body?.warehouse_id;
    return (listResponse.body?.warehouses || [])
      .filter((row) => userIdWarehouse == null || row.id === userIdWarehouse)
      .map((row) => ({ id: row.id, code: row.code }));
  } finally {
    await api.dispose();
  }
}

test('A01 错误密码停留登录页，错误提示在密码框下方且不泄露账号是否存在', async ({ page }) => {
  await page.goto('/login');
  const card = page.locator('.login-card');
  const usernameInput = card.locator('input[type="text"]');
  const passwordInput = card.locator('input[type="password"]');
  const submit = card.getByRole('button', { name: '登录', exact: true });
  // The feedback block follows the password form-group in the form markup.
  const error = card.locator(
    '.login-password-group + .login-feedback .login-error',
  );

  async function attempt(username, password) {
    await usernameInput.fill(username);
    await passwordInput.fill(password);
    const responsePromise = page.waitForResponse((response) => (
      response.url().endsWith('/api/auth/login')
      && response.request().method() === 'POST'
    ));
    await submit.click();
    await responsePromise;
    await expect(error).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    return ((await error.textContent()) || '').trim();
  }

  const knownError = await attempt(ACCOUNTS.admin, 'Wrong-A01-Password!');
  expect(knownError).toBe('用户名或密码错误');

  const unknownError = await attempt(
    `a01-missing-${Date.now()}`,
    'Wrong-A01-Password!',
  );
  expect(unknownError).toBe(knownError);
  expect(knownError).not.toMatch(/不存在|账号|not authorized|disabled/i);
  await expect(card).toBeVisible();
});

for (const role of ['outbound', 'viewer']) {
  test(`A05 ${role.toUpperCase()} 库存页只读：无勾选列、批量改派、拆票、改派、隔离与发起盘点`, async ({ page }) => {
    const api = await createApi('manager');
    let ticket;
    try {
      const tickets = await api.listTickets({ status: 'IN_STOCK' });
      ticket = (tickets.items || []).find((row) => row.pallet_count > 0)
        || (tickets.items || [])[0];
      if (!ticket) throw new Error('没有可用的库存票货');
    } finally {
      await api.dispose();
    }

    await loginFresh(page, role);
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();

    const listSection = page.locator('section.shipyard-ticket-list');
    await expect(
      listSection.getByRole('heading', { name: '票货列表', exact: true }),
    ).toBeVisible();
    await page.getByLabel('搜索票货').fill(ticket.ticket_no);
    const row = listSection.locator('tbody tr')
      .filter({ hasText: ticket.ticket_no })
      .first();
    await expect(row).toBeVisible({ timeout: 15000 });

    await expect(
      listSection.locator('thead input[type="checkbox"]'),
    ).toHaveCount(0);
    await expect(
      listSection.locator('tbody input[type="checkbox"]'),
    ).toHaveCount(0);
    await expect(
      listSection.getByRole('button', { name: '批量改派库位', exact: true }),
    ).toHaveCount(0);
    await expect(
      listSection.getByRole('checkbox', { name: '全选当前页', exact: true }),
    ).toHaveCount(0);
    await expect(
      listSection.getByRole('columnheader', { name: '隔离处置', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '发起盘点', exact: true }),
    ).toHaveCount(0);
    for (const name of ['隔离', '合格回库', '退厂', '拆票', '改派区域']) {
      await expect(
        page.getByRole('button', { name, exact: true }),
      ).toHaveCount(0);
    }

    await row.click();
    const modal = page.locator('.modal').filter({
      has: page.getByRole('heading', {
        name: `票货 ${ticket.ticket_no}`,
        exact: true,
      }),
    });
    await expect(modal).toBeVisible();
    await expect(
      modal.getByRole('button', { name: '拆票', exact: true }),
    ).toHaveCount(0);
    await expect(
      modal.getByRole('button', { name: '改派区域', exact: true }),
    ).toHaveCount(0);
    await modal.locator('.modal-close').click();
    await expect(modal).toHaveCount(0);
  });
}

const PAGE_DENIALS = {
  outbound: [
    '/admin/users?per_page=10',
    '/admin/warehouses?per_page=10',
    '/admin/zones?warehouse_id=1&per_page=10',
    '/shipyard/bindings?warehouse_id=1',
    '/shipyard/zone-mappings?warehouse_id=1',
  ],
  viewer: [
    '/admin/users?per_page=10',
    '/admin/warehouses?per_page=10',
    '/admin/zones?warehouse_id=1&per_page=10',
    '/shipyard/bindings?warehouse_id=1',
    '/shipyard/zone-mappings?warehouse_id=1',
  ],
  receiver: [
    '/shipyard/inventory/tickets?warehouse_id=1',
    '/shipyard/reports/receiving?warehouse_id=1',
    '/shipyard/outbound/orders?warehouse_id=1',
    '/admin/users?per_page=10',
    '/admin/zones?warehouse_id=1&per_page=10',
    '/shipyard/bindings?warehouse_id=1',
  ],
};

for (const role of ['outbound', 'viewer', 'receiver']) {
  test(`A07 ${role.toUpperCase()} 越权写接口与无权页面接口返回 403 且数据不变`, async () => {
    const manager = await createApi('manager');
    const actor = await createApi(role);
    try {
      const list = await manager.listTickets({ status: 'IN_STOCK' });
      const candidate = (list.items || []).find((row) => row.pallet_count > 0)
        || (list.items || [])[0];
      if (!candidate) throw new Error('没有可用的库存票货');
      const ticketId = candidate.ticket_id;
      const suffix = candidate.tag_suffixes?.[0] || '1';
      const before = await snapshotState(manager);

      const writeProbes = {
        outbound: [
          {
            path: `/shipyard/inventory/tickets/${ticketId}/move`,
            data: { bin_id: 1, reason: 'A07 越权改派应被拒绝' },
          },
          {
            path: '/shipyard/inventory/counts',
            data: { warehouse_id: 1, zone_id: 1 },
          },
          {
            path: `/shipyard/inbound/tickets/${ticketId}/quarantine`,
            data: { quantity: '1', reason: 'A07 越权隔离应被拒绝' },
          },
        ],
        viewer: [
          {
            path: `/shipyard/inventory/tickets/${ticketId}/move`,
            data: { bin_id: 1, reason: 'A07 越权改派应被拒绝' },
          },
          {
            path: '/shipyard/inventory/counts',
            data: { warehouse_id: 1, zone_id: 1 },
          },
          {
            path: '/shipyard/inbound/manifests/preview',
            data: {},
          },
        ],
        receiver: [
          {
            path: `/shipyard/inbound/tickets/${ticketId}/split`,
            data: {
              tag_suffixes: [suffix],
              reason: 'A07 越权拆票应被拒绝',
            },
          },
          {
            path: `/shipyard/inventory/tickets/${ticketId}/move`,
            data: { bin_id: 1, reason: 'A07 越权改派应被拒绝' },
          },
          {
            path: '/shipyard/inventory/counts',
            data: { warehouse_id: 1, zone_id: 1 },
          },
          {
            path: '/shipyard/inbound/manifests/preview',
            data: {},
          },
        ],
      };

      for (const probe of writeProbes[role]) {
        const response = await actor.rawPost(probe.path, probe.data);
        expect(
          response.status,
          `${role} POST ${probe.path} -> ${response.status} ${response.text}`,
        ).toBe(403);
      }
      for (const pathName of PAGE_DENIALS[role]) {
        const response = await actor.rawGet(pathName);
        expect(
          response.status,
          `${role} GET ${pathName} -> ${response.status}`,
        ).toBe(403);
      }

      const after = await snapshotState(manager);
      expect(after).toEqual(before);
    } finally {
      await actor.dispose();
      await manager.dispose();
    }
  });
}

for (const role of ['admin', 'manager']) {
  test(`A08 ${role.toUpperCase()} 仓库选择器只显示可用仓库并随切换刷新看板与列表`, async ({ page }) => {
    const expected = await loadExpectedWarehouses(role);
    expect(expected.length).toBeGreaterThan(0);

    const summaryWarehouseIds = [];
    page.on('request', (request) => {
      const url = request.url();
      if (url.includes('/api/shipyard/inventory/summary')) {
        summaryWarehouseIds.push(new URL(url).searchParams.get('warehouse_id'));
      }
    });

    await loginFresh(page, role);
    // F100: supervisors land on the workbench; open the inventory page this
    // case exercises through the sidebar entry.
    await page.getByRole('link', { name: '船厂库存看板', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();
    await expect.poll(() => summaryWarehouseIds.length).toBeGreaterThan(0);
    expect(summaryWarehouseIds[0]).toBe(String(expected[0].id));

    const picker = page.locator('span.topbar-wh-picker');
    await expect(picker).toContainText(expected[0].code);
    await picker.click();
    const options = page.locator('.topbar-wh-dropdown .topbar-wh-option');
    await expect(options).toHaveCount(expected.length);
    await expect(page.locator('.topbar-wh-dropdown .topbar-wh-code'))
      .toHaveText(expected.map((row) => row.code));
    await expect(
      page.locator('.topbar-wh-dropdown .topbar-wh-option.active .topbar-wh-code'),
    ).toHaveText(expected[0].code);

    if (expected.length > 1) {
      const target = expected[1];
      const summaryRequest = page.waitForRequest((request) => (
        request.url().includes('/api/shipyard/inventory/summary')
        && new URL(request.url()).searchParams.get('warehouse_id')
          === String(target.id)
      ));
      const ticketsRequest = page.waitForRequest((request) => (
        request.url().includes('/api/shipyard/inventory/tickets')
        && new URL(request.url()).searchParams.get('warehouse_id')
          === String(target.id)
      ));
      await options
        .filter({ has: page.getByText(target.code, { exact: true }) })
        .click();
      await Promise.all([summaryRequest, ticketsRequest]);
      await expect(picker).toContainText(target.code);
      await expect(page.locator('.topbar-wh-dropdown')).toHaveCount(0);
      expect(summaryWarehouseIds).toContain(String(target.id));
    }
  });
}

for (const role of ALL_ROLES) {
  test(`A09 ${role.toUpperCase()} 中英文切换正常、无 raw key 且可切回中文`, async ({ page }) => {
    await loginFresh(page, role);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(
      page.getByRole('button', { name: '语言', exact: true }),
    ).toBeVisible();

    const noPagesZh = '当前账号没有可用的管理端页面，请使用小程序作业。';
    const noPagesEn = 'This account has no available admin pages. Please use the mini program to work.';
    if (role === 'receiver') {
      await expect(page.getByText(noPagesZh, { exact: true })).toBeVisible();
    } else if (role === 'admin' || role === 'manager') {
      await expect(
        page.getByRole('heading', { name: '船厂工作台', exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        page.getByRole('heading', { name: '船厂库存看板', exact: true }),
      ).toBeVisible();
    }

    await page.getByRole('button', { name: '语言', exact: true }).click();
    await page.getByRole('menuitem', { name: 'English', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(
      page.getByRole('button', { name: 'Language', exact: true }),
    ).toBeVisible();

    if (role === 'receiver') {
      await expect(page.getByText(noPagesEn, { exact: true })).toBeVisible();
      await expectNoRawKeys(page);
      await page.getByRole('button', { name: 'Language', exact: true }).click();
      await page.getByRole('menuitem', { name: '中文', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(
        page.getByRole('button', { name: '语言', exact: true }),
      ).toBeVisible();
      await expect(page.getByText(noPagesZh, { exact: true })).toBeVisible();
    } else if (role === 'admin' || role === 'manager') {
      await expect(
        page.getByRole('heading', { name: 'Shipyard workbench', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('heading', { name: 'Overview', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('link', { name: 'Shipyard reports', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);

      await page.getByRole('link', { name: 'Shipyard reports', exact: true })
        .click();
      await expect(page).toHaveURL(/\/shipyard-reports$/);
      await expect(
        page.getByRole('heading', { name: 'Shipyard reports', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Receiving today', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);

      await page.getByRole('button', { name: 'Language', exact: true }).click();
      await page.getByRole('menuitem', { name: '中文', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(
        page.getByRole('heading', { name: '船厂报表', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: '今日收货', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);
    } else {
      await expect(
        page.getByRole('heading', { name: 'Shipyard Inventory', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Batch move', exact: true }),
      ).toHaveCount(0);
      await expectNoRawKeys(page);

      await page.getByRole('link', { name: 'Shipyard Outbound', exact: true })
        .click();
      await expect(page).toHaveURL(/\/shipyard-outbound$/);
      await expect(
        page.getByRole('heading', { name: 'Shipyard outbound', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Refresh', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);

      await page.getByRole('button', { name: 'Language', exact: true }).click();
      await page.getByRole('menuitem', { name: '中文', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(
        page.getByRole('heading', { name: '船厂正式出库', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: '刷新', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);
    }
  });
}

for (const role of ALL_ROLES) {
  test(`A10 ${role.toUpperCase()} 页面正常加载无未捕获异常且不出现 role=alert`, async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await loginFresh(page, role);
    if (role === 'receiver') {
      await expect(
        page.getByText('当前账号没有可用的管理端页面，请使用小程序作业。', {
          exact: true,
        }),
      ).toBeVisible();
    } else if (role === 'admin' || role === 'manager') {
      await expect(
        page.getByRole('heading', { name: '船厂工作台', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByTestId('workbench-card-pending-receiving'),
      ).toBeVisible({ timeout: 15000 });
      await expect(
        page.getByText('加载中…', { exact: true }),
      ).toHaveCount(0);
    } else {
      await expect(
        page.getByRole('heading', { name: '船厂库存看板', exact: true }),
      ).toBeVisible();
      await expect(
        page.locator('section.shipyard-ticket-list .data-table-wrapper'),
      ).toBeVisible({ timeout: 15000 });
      const countsSection = page
        .getByRole('heading', { name: '盘点', exact: true })
        .locator('xpath=ancestor::section[1]');
      await expect(
        countsSection.locator('.data-table-wrapper'),
      ).toBeVisible({ timeout: 15000 });
      await expect(page.getByText('加载中…', { exact: true })).toHaveCount(0);
    }

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(
      page.getByText('无权限访问，请联系管理员'),
    ).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });
}

test('A04 /dashboard 旧路径应重定向到默认落地页', async ({ page }) => {
  await loginFresh(page, 'manager');
  await page.goto('/dashboard');
  // F100: the manager's default landing is the read-only workbench.
  await expect(page).toHaveURL(/\/shipyard-workbench$/);
});


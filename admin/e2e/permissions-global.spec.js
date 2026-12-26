import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { ACCOUNTS, loginAs } from './fixtures.js';
import { createApi } from './api.js';

// B89/F161 global login/navigation/permission coverage (A01, A04, A07, A09,
// A10). The surviving cases exercise login, retained pre-warehouse API
// permission denials, i18n and the new pre-warehouse default landing.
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

async function snapshotState(manager) {
  const objects = await manager.rawGet(
    '/shipyard/prewarehouse/in-stock-objects?warehouse_id=1&limit=200',
  );
  const locations = await manager.rawGet(
    '/shipyard/prewarehouse/in-stock-locations?warehouse_id=1',
  );
  const pools = await manager.rawGet(
    '/shipyard/prewarehouse/pools?warehouse_id=1&limit=200',
  );
  expect(objects.status, objects.text).toBe(200);
  expect(locations.status, locations.text).toBe(200);
  expect(pools.status, pools.text).toBe(200);
  return {
    objects: objects.body,
    locations: locations.body,
    pools: pools.body,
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

const PAGE_DENIALS = {
  outbound: [
    '/admin/users?per_page=10',
    '/admin/warehouses?per_page=10',
    '/admin/zones?warehouse_id=1&per_page=10',
    '/shipyard/prewarehouse/in-stock-objects?warehouse_id=1&limit=1',
  ],
  viewer: [
    '/admin/users?per_page=10',
    '/admin/warehouses?per_page=10',
    '/admin/zones?warehouse_id=1&per_page=10',
  ],
  receiver: [
    '/admin/users?per_page=10',
    '/admin/zones?warehouse_id=1&per_page=10',
  ],
};

const WRITE_PROBES = [
  {
    path: '/shipyard/prewarehouse/imports',
    data: {},
  },
];

for (const role of ['outbound', 'viewer', 'receiver']) {
  test(`A07 ${role.toUpperCase()} 越权写接口与无权页面接口返回 403 且数据不变`, async () => {
    const manager = await createApi('manager');
    const actor = await createApi(role);
    try {
      const before = await snapshotState(manager);

      for (const probe of WRITE_PROBES) {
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

for (const role of ALL_ROLES) {
  test(`A09 ${role.toUpperCase()} 中英文切换正常、无 raw key 且可切回中文`, async ({ page }) => {
    const noPagesZh = '当前账号没有可用的管理端页面，请使用小程序作业。';
    const noPagesEn = 'This account has no available admin pages. Please use the mini program to work.';
    await loginFresh(page, role);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(
      page.getByRole('button', { name: '语言', exact: true }),
    ).toBeVisible();

    if (role === 'outbound') {
      await expect(page.getByText(noPagesZh, { exact: true })).toBeVisible();
    } else {
      await expect(
        page.getByRole('heading', { name: '前置仓到货', exact: true }),
      ).toBeVisible();
    }

    await page.getByRole('button', { name: '语言', exact: true }).click();
    await page.getByRole('menuitem', { name: 'English', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(
      page.getByRole('button', { name: 'Language', exact: true }),
    ).toBeVisible();

    if (role === 'outbound') {
      await expect(page.getByText(noPagesEn, { exact: true })).toBeVisible();
      await expectNoRawKeys(page);
      await page.getByRole('button', { name: 'Language', exact: true }).click();
      await page.getByRole('menuitem', { name: '中文', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(
        page.getByRole('button', { name: '语言', exact: true }),
      ).toBeVisible();
      await expect(page.getByText(noPagesZh, { exact: true })).toBeVisible();
    } else {
      await expect(
        page.getByRole('heading', { name: 'Pre-warehouse Arrivals', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('link', { name: 'Pre-warehouse counting', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);

      await page.getByRole('link', { name: 'Pre-warehouse counting', exact: true }).click();
      await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting$/);
      await expect(
        page.getByRole('heading', { name: 'Pre-warehouse counting', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);

      await page.getByRole('button', { name: 'Language', exact: true }).click();
      await page.getByRole('menuitem', { name: '中文', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
      await expect(
        page.getByRole('heading', { name: '前置仓清点', exact: true }),
      ).toBeVisible();
      await expectNoRawKeys(page);
    }
  });
}

for (const role of ALL_ROLES) {
  test(`A10 ${role.toUpperCase()} 默认落点正常加载无未捕获异常且不出现 role=alert`, async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await loginFresh(page, role);
    if (role === 'outbound') {
      await expect(
        page.getByText('当前账号没有可用的管理端页面，请使用小程序作业。', {
          exact: true,
        }),
      ).toBeVisible();
    } else {
      await expect(
        page.getByRole('heading', { name: '前置仓到货', exact: true }),
      ).toBeVisible();
      await expect(page.getByText('加载中…', { exact: true })).toHaveCount(0);
    }

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(
      page.getByText('无权限访问，请联系管理员'),
    ).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });
}

test('A04 /dashboard 旧路径应重定向到新默认落地页', async ({ page }) => {
  await loginFresh(page, 'manager');
  await page.goto('/dashboard');
  await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
  await expect(
    page.getByRole('heading', { name: '前置仓到货', exact: true }),
  ).toBeVisible();
});

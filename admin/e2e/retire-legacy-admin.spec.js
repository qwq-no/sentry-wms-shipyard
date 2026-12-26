import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/158',
);

const PREWAREHOUSE_PAGES = [
  { link: '前置仓到货', path: '/shipyard-prewarehouse' },
  { link: '在库状态', path: '/shipyard-prewarehouse/locations' },
  { link: '前置仓清点', path: '/shipyard-prewarehouse/counting' },
];

const RETIRED_PATHS = [
  '/shipyard-inventory',
  '/shipyard-inbound',
  '/shipyard-inbound-batches',
  '/shipyard-inbound-exceptions',
  '/shipyard-outbound',
  '/shipyard-reports',
  '/shipyard-settings',
  '/shipyard-prewarehouse/pools',
];

const RETIRED_SHIPYARD_LINKS = [
  '船厂库存看板',
  '船厂报表',
  '船厂正式出库',
  '船厂入库导入',
  '入库分配确认',
  '入库异常处理',
  '船号与区域配置',
  '待实收同名货池',
];

const FORBIDDEN_API_PREFIXES = [
  '/api/shipyard/inventory',
  '/api/shipyard/inbound',
  '/api/shipyard/outbound',
  '/api/shipyard/reports',
  '/api/shipyard/bindings',
  '/api/shipyard/zone-mappings',
  '/api/shipyard/prewarehouse/pools',
];

test('F158 管理员默认进入前置仓到货，新导航不含任何旧票货入口', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAs(page, 'admin');

  await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
  await expect(
    page.getByRole('heading', { name: '前置仓到货', exact: true }),
  ).toBeVisible();

  const sidebar = page.locator('nav.sidebar');
  for (const name of [...PREWAREHOUSE_PAGES.map((item) => item.link), '基础数据', '用户', '审计日志']) {
    await expect(sidebar.getByRole('link', { name, exact: true })).toBeVisible();
  }
  for (const name of RETIRED_SHIPYARD_LINKS) {
    await expect(sidebar.getByRole('link', { name, exact: true })).toHaveCount(0);
  }
  await expect(page.getByText('无权限访问，请联系管理员')).toHaveCount(0);

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const metrics = {};
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    await expect(
      page.getByRole('heading', { name: '前置仓到货', exact: true }),
    ).toBeVisible();
    await expect(page.locator('main .data-table-wrapper, main .shipyard-table-wrap').first())
      .toBeVisible({ timeout: 15000 });
    metrics[`${viewport.width}x${viewport.height}`] = await page.evaluate(() => {
      const doc = document.documentElement;
      const tableWraps = Array.from(
        document.querySelectorAll('main .data-table-wrapper, main .shipyard-table-wrap'),
      );
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        docClientWidth: doc.clientWidth,
        docScrollWidth: doc.scrollWidth,
        horizontalOverflow: doc.scrollWidth > doc.clientWidth + 1,
        tableWrapCount: tableWraps.length,
        tableMaxScrollDelta: Math.max(
          0,
          ...tableWraps.map((element) => element.scrollWidth - element.clientWidth),
        ),
      };
    });
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `158-admin-default-${viewport.width}x${viewport.height}.png`),
    });
  }
  fs.writeFileSync(
    path.join(EVIDENCE_DIR, '158-layout-metrics.json'),
    `${JSON.stringify(metrics, null, 2)}\n`,
  );
  for (const measured of Object.values(metrics)) {
    expect(measured.horizontalOverflow).toBe(false);
    expect(measured.tableWrapCount).toBeGreaterThan(0);
    expect(measured.tableMaxScrollDelta).toBeLessThanOrEqual(1);
  }
});

test('F158 旧票货六页、旧设置与旧 pools 共八条路径均回落新默认页且不请求旧接口', async ({ page }) => {
  const legacyRequests = [];
  await loginAs(page, 'admin');

  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (FORBIDDEN_API_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      legacyRequests.push(pathname);
    }
  });

  for (const legacyPath of RETIRED_PATHS) {
    await page.goto(legacyPath);
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await expect(
      page.getByRole('heading', { name: '前置仓到货', exact: true }),
    ).toBeVisible();
    for (const name of RETIRED_SHIPYARD_LINKS) {
      await expect(page.locator('nav.sidebar').getByRole('link', { name, exact: true }))
        .toHaveCount(0);
    }
  }
  expect(legacyRequests).toEqual([]);
});

test('F158 新前置仓到货、在库状态、清点三页仍可从导航进入', async ({ page }) => {
  await loginAs(page, 'admin');
  await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);

  for (const target of PREWAREHOUSE_PAGES) {
    await page.locator('nav.sidebar')
      .getByRole('link', { name: target.link, exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`${target.path.replaceAll('/', '\\/')}$`));
    await expect(
      page.getByRole('heading', { name: target.link, exact: true }),
    ).toBeVisible();
    for (const name of RETIRED_SHIPYARD_LINKS) {
      await expect(page.locator('nav.sidebar').getByRole('link', { name, exact: true }))
        .toHaveCount(0);
    }
  }
});

test('F158 无 inbound 权限的 OUTBOUND 登录与直达新前置仓均被拦截', async ({ page }) => {
  await loginAs(page, 'outbound');
  await expect(page).toHaveURL(/\/$/);
  const noPages = '当前账号没有可用的管理端页面，请使用小程序作业。';
  await expect(page.getByText(noPages, { exact: true })).toBeVisible();

  for (const target of PREWAREHOUSE_PAGES) {
    await page.goto(target.path);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText(noPages, { exact: true })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: target.link, exact: true }),
    ).toHaveCount(0);
  }
  for (const name of RETIRED_SHIPYARD_LINKS) {
    await expect(page.locator('nav.sidebar').getByRole('link', { name, exact: true }))
      .toHaveCount(0);
  }
});

test('F158 用户页面权限选项不再提供已下线的船厂出库与船号区域配置', async ({ page }) => {
  await loginAs(page, 'admin');
  await page.locator('nav.sidebar').getByRole('link', { name: '用户', exact: true }).click();
  await expect(page).toHaveURL(/\/users$/);
  await page.getByRole('button', { name: '新建用户', exact: true }).click();
  const modal = page.locator('.modal').filter({
    has: page.getByRole('heading', { name: '新建用户', exact: true }),
  });
  await expect(modal).toBeVisible();
  await expect(
    modal.getByRole('checkbox', { name: '审计日志', exact: true }),
  ).toBeVisible();
  // "船厂正式出库" still exists as a mobile function grant. Scope this
  // assertion to the backend-page-permission group where the retired page
  // option must be gone.
  const pagePermissions = modal.locator('.form-group').filter({
    has: page.getByText('后台页面权限', { exact: true }),
  });
  await expect(
    pagePermissions.getByRole('checkbox', { name: '审计日志', exact: true }),
  ).toBeVisible();
  for (const name of ['船厂正式出库', '船厂库存看板', '船厂报表', '船号与区域配置']) {
    await expect(pagePermissions.getByRole('checkbox', { name, exact: true })).toHaveCount(0);
  }
  await modal.getByRole('button', { name: '取消', exact: true }).click();
  await expect(modal).toHaveCount(0);
});

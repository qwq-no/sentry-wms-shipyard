import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';

// F158 read-only smoke: after the legacy ticket pages were retired, a manager
// lands on pre-warehouse arrivals and can open the three remaining workflow
// pages from the sidebar. Nothing is submitted, so the restored dev database
// must be identical to the pre-run backup.
test('F158 新默认落地只读烟测：主管可进入前置仓三页且不产生写请求', async ({ page }) => {
  await loginAs(page, 'manager');
  await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
  await expect(
    page.getByRole('heading', { name: '前置仓到货', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('无权限访问，请联系管理员')).toHaveCount(0);
  await expect(page.locator('span.topbar-wh-picker')).toContainText('APT-LAB');
  await expect(page.getByRole('link', { name: '船厂库存看板', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '船厂正式出库', exact: true })).toHaveCount(0);

  const writes = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && pathname.startsWith('/api/')) {
      writes.push(`${request.method()} ${pathname}`);
    }
  });

  const pages = [
    { link: '前置仓到货', path: '/shipyard-prewarehouse' },
    { link: '在库状态', path: '/shipyard-prewarehouse/locations' },
    { link: '前置仓清点', path: '/shipyard-prewarehouse/counting' },
  ];
  for (const target of pages) {
    await page.locator('nav.sidebar')
      .getByRole('link', { name: target.link, exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`${target.path.replaceAll('/', '\\/')}$`));
    await expect(
      page.getByRole('heading', { name: target.link, exact: true }),
    ).toBeVisible();
    await expect(page.getByText('无权限访问，请联系管理员')).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});

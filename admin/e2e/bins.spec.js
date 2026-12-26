import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import { loginAs } from './fixtures.js';
import { WAREHOUSE_ID, VIEWPORT, createZoneWithBins } from './inventory-helpers.js';

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/161',
);

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
});

// F161: the retained bins page is base-data only. It must read /admin/bins and
// /admin/zones, render the base detail from that list row, and never call the
// retired ticket occupancy API again.
test('F161 库位页只读 /admin 基础数据，详情无旧票货占用且无旧接口请求', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const fixture = await createZoneWithBins(api, 'F161', 1);
    const bin = fixture.bins[0];
    const apiRequests = [];
    const apiFailures = [];

    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/')) {
        apiRequests.push({
          method: request.method(),
          pathname: url.pathname,
          searchParams: Object.fromEntries(url.searchParams),
        });
      }
    });
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/api/') && response.status() >= 400) {
        apiFailures.push({ status: response.status(), pathname: url.pathname, search: url.search });
      }
    });

    await loginAs(page, 'admin');
    await expect(
      page.getByRole('heading', { name: '前置仓到货', exact: true }),
    ).toBeVisible();
    const binsRequestStart = apiRequests.length;
    await page.getByRole('link', { name: '基础数据', exact: true }).click();
    await page.locator('.data-tabs')
      .getByRole('link', { name: '库位', exact: true })
      .click();
    await expect(page).toHaveURL(/\/data\/bins$/);
    await expect(
      page.getByRole('heading', { name: '库位', exact: true }),
    ).toBeAttached();

    const table = page.locator('table.data-table');
    const headers = table.locator('thead th');
    await expect(headers.filter({ hasText: '库位编码' })).toHaveCount(1);
    await expect(headers.filter({ hasText: '条码' })).toHaveCount(1);
    await expect(headers.filter({ hasText: '类型' })).toHaveCount(1);
    await expect(headers.filter({ hasText: '区域' })).toHaveCount(1);
    for (const retiredHeader of ['票货数', '托盘数', '在库数量']) {
      await expect(table.getByRole('columnheader', { name: retiredHeader, exact: true })).toHaveCount(0);
    }

    await page.getByPlaceholder('按库位编码或条码搜索').fill(bin.bin_code);
    const row = table.locator('tbody tr').filter({ hasText: bin.bin_code }).first();
    await expect(row).toBeVisible();
    const cells = row.locator('td');
    await expect(cells).toHaveCount(8);
    await expect(cells.nth(0)).toHaveText(bin.bin_code);
    await expect(cells.nth(1)).toHaveText(bin.bin_barcode);
    await expect(cells.nth(2)).toHaveText('Staging');
    await expect(cells.nth(3)).toHaveText(fixture.zone.zone_name);
    await expect(cells.nth(5)).toHaveText('0');
    await expect(cells.nth(6)).toHaveText('是');

    await expect.poll(() => apiRequests.some((request) => (
      request.method === 'GET'
      && request.pathname === '/api/admin/bins'
      && request.searchParams.warehouse_id === String(WAREHOUSE_ID)
      && request.searchParams.q === bin.bin_code
    ))).toBe(true);
    await expect.poll(() => apiRequests.some((request) => (
      request.method === 'GET'
      && request.pathname === '/api/admin/zones'
      && request.searchParams.warehouse_id === String(WAREHOUSE_ID)
    ))).toBe(true);

    const requestsBeforeDetail = apiRequests.length;
    await row.click();
    const modal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: `库位 ${bin.bin_code}`, exact: true }),
    });
    await expect(modal).toBeVisible();
    const detail = modal.locator('.detail-grid');
    await expect(detail).toContainText(bin.bin_code);
    await expect(detail).toContainText(bin.bin_barcode);
    await expect(detail).toContainText('Staging');
    await expect(detail).toContainText(fixture.zone.zone_name);
    await expect(modal.getByRole('button', { name: '编辑', exact: true })).toBeVisible();
    await expect(modal).not.toContainText('当前占用票货');
    await expect(modal).not.toContainText('定置船号');
    await expect(modal.getByRole('columnheader', { name: 'SKU', exact: true })).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(apiRequests.length, '打开详情不得再请求旧/额外的详情接口').toBe(requestsBeforeDetail);

    const binsRequests = apiRequests.slice(binsRequestStart);
    const legacyRequests = binsRequests.filter((request) => (
      /^\/api\/shipyard\/(?:inventory|inbound|outbound|reports|bindings|zone-mappings)(?:\/|$)/.test(request.pathname)
      || /^\/api\/admin\/bins\/\d+$/.test(request.pathname)
    ));
    expect(legacyRequests, '库位页不得请求旧 /shipyard/inventory/bins 或详情接口').toEqual([]);
    expect(apiFailures, '库位页不得有占位 404/失败 API 响应').toEqual([]);

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(EVIDENCE_DIR, '161-bins-detail.png') });
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '161-bins-network.json'),
      `${JSON.stringify({
        page: '/data/bins',
        bin: { bin_id: bin.bin_id, bin_code: bin.bin_code, zone_name: fixture.zone.zone_name },
        apiRequests,
        binsRequests,
        legacyRequests,
        apiFailures,
        detailRequestCount: apiRequests.length - requestsBeforeDetail,
      }, null, 2)}\n`,
    );
  } finally {
    await api.dispose();
  }
});

import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import { loginAs } from './fixtures.js';
import { formatQuantity } from '../src/utils/shipyardDisplay.js';
import {
  WAREHOUSE_ID,
  VIEWPORT,
  requireOk,
  uniqueSuffix,
  createZoneWithBins,
  pickTicket,
  moveTicketViaApi,
} from './inventory-helpers.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
});

// F96: the Bins page must show B94 shipyard occupancy in the list itself and
// keep the detail on cargo tickets. The old SKU inventory endpoint must not be
// called for the detail any more.
test('B96 库位列表不点开可见船厂占用，详情显示船厂票货而非旧 SKU', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const fixture = await createZoneWithBins(api, 'B96', 1);
    const bin = fixture.bins[0];
    const ticket = await pickTicket(
      api,
      (row) => row.status === 'IN_STOCK' && Number(row.on_hand_quantity) > 0,
      'B96 占用票货',
    );
    await moveTicketViaApi(
      api,
      ticket.ticket_id,
      bin.bin_id,
      `B96 ${uniqueSuffix()}`,
      false,
    );

    const occupancy = requireOk(
      await api.rawGet(
        `/shipyard/inventory/bins?warehouse_id=${WAREHOUSE_ID}&include_inactive=true`,
      ),
      '读取船厂库位占用',
    ).bins.find((row) => row.bin_id === bin.bin_id);
    expect(occupancy, '新库位应出现在 B94 占用列表').toBeTruthy();
    expect(occupancy.ticket_count).toBeGreaterThan(0);

    const legacyDetailRequests = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/admin\/bins\/\d+$/.test(path)) legacyDetailRequests.push(path);
    });

    await loginAs(page, 'admin');
    await page.getByRole('link', { name: '基础数据', exact: true }).click();
    const tabs = page.locator('.data-tabs');
    await tabs.getByRole('link', { name: '库位', exact: true }).click();
    await expect(page).toHaveURL(/\/data\/bins$/);
    await expect(
      page.getByRole('heading', { name: '库位', exact: true }),
    ).toBeAttached();

    await page.getByPlaceholder('按库位编码或条码搜索').fill(bin.bin_code);
    const row = page.locator('table.data-table tbody tr')
      .filter({ hasText: bin.bin_code })
      .first();
    await expect(row).toBeVisible();
    const cells = row.locator('td');
    await expect(cells.nth(4)).toHaveText(String(occupancy.ticket_count));
    await expect(cells.nth(5)).toHaveText(String(occupancy.pallet_count));
    await expect(cells.nth(6)).toHaveText(formatQuantity(occupancy.on_hand_quantity));

    await row.click();
    const modal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: `库位 ${bin.bin_code}`, exact: true }),
    });
    await expect(modal).toBeVisible();
    await expect(modal.getByText('当前占用票货', { exact: true })).toBeVisible();
    const ticketRow = modal.locator('table.data-table tbody tr')
      .filter({ hasText: ticket.ticket_no });
    await expect(ticketRow).toHaveCount(1);
    await expect(ticketRow).toContainText(ticket.ship_no);
    await expect(ticketRow).toContainText(formatQuantity(ticket.on_hand_quantity));
    await expect(ticketRow.getByText('在库', { exact: true })).toHaveAttribute('title', 'IN_STOCK');
    await expect(modal.getByRole('columnheader', { name: 'SKU', exact: true })).toHaveCount(0);
    await expect(modal).not.toContainText('库存信息');
    expect(legacyDetailRequests, '详情不得再请求旧 /admin/bins/<id>').toEqual([]);
  } finally {
    await api.dispose();
  }
});

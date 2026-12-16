import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';

// B87: ticket detail and count modals use the lg width, and the count
// confirmation must be scrolled into view without any extra user action.
const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_OUT = process.env.B87_EVIDENCE_OUT || path.join(ADMIN_ROOT, '.run');
const VIEWPORT = { width: 1440, height: 900 };

function evidencePath(name) {
  fs.mkdirSync(EVIDENCE_OUT, { recursive: true });
  return path.join(EVIDENCE_OUT, name);
}

test('库存票货详情无横向滚动，盘点二次确认自动进入视口', async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  const api = await createApi();
  try {
    const ticketData = await api.listTickets({ status: 'IN_STOCK' });
    // B89: pick a ticket that is also countable (on_hand > 0) and use its
    // own zone. The summary's ticket_count includes non-countable statuses
    // (cancelled/quarantined), so choosing a "has tickets" zone can now pick
    // a zone whose tickets cannot open a count.
    const ticket = (ticketData.items || []).find(
      (row) => row.pallet_count > 0
        && Number(row.on_hand_quantity) > 0
        && row.zone_id,
    );
    expect(ticket, '需要一张 IN_STOCK 票货用于打开详情').toBeTruthy();

    const summaryResult = await api.rawGet(
      '/shipyard/inventory/summary?warehouse_id=1',
    );
    expect(summaryResult.ok, `读取库存汇总失败：${summaryResult.text}`).toBe(true);
    const zone = (summaryResult.body.zones || []).find(
      (row) => row.zone_id === ticket.zone_id,
    );
    expect(zone, '需要票货所在的可盘点区域').toBeTruthy();

    const countWrites = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const { pathname } = new URL(request.url());
      if (/\/api\/shipyard\/inventory\/counts\/[^/]+\/(cancel|approve)$/.test(pathname)) {
        countWrites.push(pathname);
      }
    });

    await loginAs(page, 'manager');
    await page.getByRole('link', { name: '船厂库存看板' }).click();
    await expect(page).toHaveURL(/\/shipyard-inventory$/);

    await page.getByLabel('搜索票货').fill(ticket.ticket_no);
    const row = page
      .locator('section.shipyard-ticket-list tbody tr')
      .filter({ hasText: ticket.ticket_no })
      .first();
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.click();

    const detailModal = page.locator('.modal').filter({
      has: page.getByRole('heading', {
        name: `票货 ${ticket.ticket_no}`,
        exact: true,
      }),
    });
    await expect(detailModal).toBeVisible();
    await expect(detailModal.locator('.detail-grid')).toBeVisible();
    const detailGeometry = await detailModal.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
    }));
    expect(detailGeometry.width).toBeGreaterThanOrEqual(760);
    expect(detailGeometry.scrollWidth).toBeLessThanOrEqual(
      detailGeometry.clientWidth + 1,
    );
    await page.screenshot({ path: evidencePath('b87-ticket-detail.png') });
    await detailModal.locator('.modal-close').click();
    await expect(detailModal).toHaveCount(0);

    await page
      .getByLabel(`选择票货 ${ticket.ticket_no}`, { exact: true })
      .check();
    await page
      .getByRole('button', { name: '批量改派库位', exact: true })
      .click();
    const batchModal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: /^批量改派库位（1 票）$/ }),
    });
    await expect(batchModal).toBeVisible();
    const batchGeometry = await batchModal.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
    }));
    expect(batchGeometry.width).toBeGreaterThanOrEqual(760);
    expect(batchGeometry.scrollWidth).toBeLessThanOrEqual(
      batchGeometry.clientWidth + 1,
    );
    await page.screenshot({ path: evidencePath('b87-batch-move.png') });
    await batchModal.locator('.modal-close').click();
    await expect(batchModal).toHaveCount(0);

    await page.getByRole('button', { name: '发起盘点', exact: true }).click();
    const createModal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: '发起盘点', exact: true }),
    });
    await expect(createModal).toBeVisible();
    await createModal.getByLabel('盘点区域').selectOption(String(zone.zone_id));
    await createModal.getByRole('button', { name: '创建盘点单', exact: true }).click();

    const countModal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: /^盘点单 / }),
    });
    await expect(countModal).toBeVisible({ timeout: 15000 });
    await expect(countModal.getByText('DRAFT', { exact: true })).toBeVisible();
    const countGeometry = await countModal.evaluate((node) => ({
      width: node.getBoundingClientRect().width,
      clientWidth: node.clientWidth,
      scrollWidth: node.scrollWidth,
    }));
    expect(countGeometry.width).toBeGreaterThanOrEqual(760);
    expect(countGeometry.scrollWidth).toBeLessThanOrEqual(
      countGeometry.clientWidth + 1,
    );
    await page.screenshot({ path: evidencePath('b87-count-modal.png') });

    await countModal.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await countModal.getByRole('button', { name: '取消盘点', exact: true }).click();
    const confirm = page.getByTestId('count-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toBeInViewport();
    const confirmGeometry = await confirm.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        viewportHeight: window.innerHeight,
      };
    });
    expect(confirmGeometry.top).toBeGreaterThanOrEqual(0);
    expect(confirmGeometry.bottom).toBeLessThanOrEqual(confirmGeometry.viewportHeight);
    expect(countWrites).toEqual([]);
    await page.screenshot({ path: evidencePath('b87-count-confirm.png') });

    await confirm.getByRole('button', { name: '返回', exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect(countModal.getByText('DRAFT', { exact: true })).toBeVisible();
    expect(countWrites).toEqual([]);
    await countModal.locator('.modal-close').click();
    await expect(countModal).toHaveCount(0);

    fs.writeFileSync(
      evidencePath('b87-modal-metrics.json'),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          viewport: VIEWPORT,
          ticketNo: ticket.ticket_no,
          detailModal: detailGeometry,
          batchMoveModal: batchGeometry,
          countModal: countGeometry,
          confirm: confirmGeometry,
          countWriteRequests: countWrites,
        },
        null,
        2,
      ),
    );
  } finally {
    await api.dispose();
  }
});

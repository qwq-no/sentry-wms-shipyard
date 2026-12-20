import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';

// B74 admin business chains. The fixtures are built through the public HTTP
// API, then the operation itself is performed through the real UI; every
// write is read back through the API. The dev database is restored by
// tools/e2e_ui/run.ps1 after the run — no test cleans up after itself.
test.describe.configure({ mode: 'serial' });

// One ticket must not be reused across the chain, including a ticket that a
// return puts back into stock.
const usedTicketIds = new Set();

async function pickInStock(api, label, predicate) {
  const data = await api.listTickets({ status: 'IN_STOCK' });
  const ticket = (data.items || []).find(
    (row) => !usedTicketIds.has(row.ticket_id) && predicate(row),
  );
  if (!ticket) throw new Error(`没有可用的 IN_STOCK 票：${label}`);
  usedTicketIds.add(ticket.ticket_id);
  return ticket;
}

test('装车闸门 → 退回入库 → 撤销装车', async ({ page }) => {
  const api = await createApi();
  try {
    const ticket = await pickInStock(
      api,
      '装车闸门链',
      (row) => row.pallet_count > 0,
    );
    const fixture = await api.createLoadedOrder(ticket.ticket_id);
    const loaded = await api.getOrder(fixture.orderId);
    expect(loaded.order.status).toBe('LOADED');

    await loginAs(page, 'manager');
    await page.getByRole('link', { name: '船厂正式出库' }).click();
    await expect(page).toHaveURL(/\/shipyard-outbound$/);
    await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();

    const ordersSection = page
      .getByRole('heading', { name: '正式出库任务与装车' })
      .locator('xpath=ancestor::section[1]');
    const orderRow = ordersSection.locator('tbody tr').filter({
      hasText: fixture.orderNo,
    });
    await expect(orderRow).toBeVisible({ timeout: 20000 });
    await orderRow.getByRole('button', { name: '查看任务' }).click();

    const detailHeading = page.getByRole('heading', {
      name: `正式出库单 · ${fixture.orderNo}`,
      exact: true,
    });
    await expect(detailHeading).toBeVisible({ timeout: 15000 });
    const detailSection = detailHeading.locator('xpath=ancestor::*[@role="dialog"][1]');

    // 装车闸门（负向）：任务仍 OUTBOUND，但订单 LOADED 时撤销出库必须被挡。
    await detailSection
      .getByRole('button', { name: '撤销出库', exact: true })
      .click();
    const reverseModal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: '撤销出库', exact: true }),
    });
    await expect(reverseModal).toBeVisible();
    await reverseModal.getByLabel('撤销原因').fill('B74 装车闸门：撤销出库应被拒绝');
    await reverseModal.getByRole('button', { name: '确认撤销', exact: true }).click();
    await expect(
      reverseModal.getByText('该出库单已装车 → 请先撤销装车再撤销出库。'),
    ).toBeVisible();

    const afterGate = await api.getOrder(fixture.orderId);
    expect(afterGate.order.status).toBe('LOADED');
    expect(
      afterGate.tasks.find((row) => row.task_id === fixture.taskId)?.status,
    ).toBe('OUTBOUND');
    expect(await api.reversalsForTask(fixture.taskId)).toHaveLength(0);

    await reverseModal.getByRole('button', { name: '取消', exact: true }).click();
    await expect(reverseModal).toHaveCount(0);

    // 退回入库正链：先选该票、填原因，再由 API 复核订单仍 LOADED、票回库。
    await detailSection
      .getByRole('button', { name: '退回入库', exact: true })
      .click();
    const returnModal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: '退回入库', exact: true }),
    });
    await expect(returnModal).toBeVisible();
    await returnModal.getByLabel('退回票货').selectOption(fixture.ticketId);
    await returnModal
      .getByLabel('退回原因')
      .fill('B74 退回入库正链：整票退回');
    await returnModal.getByRole('button', { name: '确认退回', exact: true }).click();
    await expect(
      page.getByText('票货已退回入库。', { exact: true }),
    ).toBeVisible();
    await expect(returnModal).toHaveCount(0);

    await expect(
      detailSection.getByRole('heading', { name: '退回记录', exact: true }),
    ).toBeVisible();
    const returnsTable = detailSection
      .locator('h4', { hasText: '退回记录' })
      .locator('xpath=following-sibling::div[1]//table');
    const returnRow = returnsTable
      .locator('tbody tr')
      .filter({ hasText: fixture.ticketNo });
    await expect(returnRow).toBeVisible();
    await expect(returnRow).toContainText('B74 退回入库正链：整票退回');

    const afterReturn = await api.getOrder(fixture.orderId);
    expect(afterReturn.order.status).toBe('LOADED');
    const returnRecord = afterReturn.returns.find(
      (row) => row.ticket_id === fixture.ticketId,
    );
    expect(returnRecord?.ticket_no).toBe(fixture.ticketNo);
    expect((await api.getTicket(fixture.ticketId)).status).toBe('IN_STOCK');

    // 撤销装车正链：退回后订单仍是 LOADED，撤销装车回到已出库。
    await detailSection
      .getByRole('button', { name: '撤销装车', exact: true })
      .click();
    const unloadModal = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: '撤销装车', exact: true }),
    });
    await expect(unloadModal).toBeVisible();
    await unloadModal.getByLabel('撤销原因').fill('B74 撤销装车正链');
    await unloadModal
      .getByRole('button', { name: '确认撤销装车', exact: true })
      .click();
    await expect(
      page.getByText('装车已撤销，单据回到已出库。', { exact: true }),
    ).toBeVisible();
    await expect(unloadModal).toHaveCount(0);
    await expect(
      detailSection
        .locator('.shipyard-section-heading')
        .getByText('已出库', { exact: true }),
    ).toBeVisible();

    expect((await api.getOrder(fixture.orderId)).order.status).toBe('OUTBOUND');
  } finally {
    await api.dispose();
  }
});


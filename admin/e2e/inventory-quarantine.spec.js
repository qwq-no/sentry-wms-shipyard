import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import { formatQuantity } from '../src/utils/shipyardDisplay.js';

// B88: the inventory screen gets a create-quarantine entry, and the source
// ticket can only be split when the warehouse has a quarantine zone/bin.
const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_OUT = process.env.B88_EVIDENCE_OUT || path.join(ADMIN_ROOT, '.run');
const VIEWPORT = { width: 1440, height: 900 };
const ZONE_MISSING_MESSAGE = '仓库还没有隔离区 → 先到「基础数据」→「区域」新建隔离区类型并配置库位。';

function evidencePath(name) {
  fs.mkdirSync(EVIDENCE_OUT, { recursive: true });
  return path.join(EVIDENCE_OUT, name);
}

function ticketRow(page, ticketNo) {
  return page
    .locator('section.shipyard-ticket-list tbody tr')
    .filter({ hasText: ticketNo })
    .first();
}

async function openInventory(page) {
  await loginAs(page, 'admin');
  await page.getByRole('link', { name: '船厂库存看板' }).click();
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
}

test('B88 ADMIN 在库存页创建隔离票并合格回库', async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  const api = await createApi();
  const metrics = {};
  try {
    const tickets = await api.listTickets({ status: 'IN_STOCK' });
    // B89: the backend also refuses to empty declared_quantity. After other
    // specs run, on_hand can exceed declared (count adjustment), so require
    // both quantities (and received) to leave room for a 1-unit quarantine.
    const source = (tickets.items || []).find(
      (row) => Number(row.on_hand_quantity) > 1
        && Number(row.declared_quantity) > 1
        && Number(row.received_quantity) > 1,
    );
    expect(source, '需要一张在库数量大于 1 的 IN_STOCK 票货').toBeTruthy();
    await api.ensureQuarantineBin();
    metrics.sourceTicket = {
      ticketNo: source.ticket_no,
      onHandBefore: source.on_hand_quantity,
      statusBefore: source.status,
    };

    await openInventory(page);
    await page.getByLabel('搜索票货').fill(source.ticket_no);
    const sourceRow = ticketRow(page, source.ticket_no);
    await expect(sourceRow).toBeVisible({ timeout: 15000 });
    await sourceRow.getByRole('button', { name: '隔离', exact: true }).click();

    const createModal = page.locator('.modal').filter({
      has: page.getByRole('heading', {
        name: `创建隔离票 ${source.ticket_no}`,
        exact: true,
      }),
    });
    await expect(createModal).toBeVisible();
    await expect(createModal.getByText(source.ticket_no, { exact: true })).toBeVisible();
    await expect(createModal.getByText(formatQuantity(source.on_hand_quantity), { exact: true })).toBeVisible();
    await createModal.getByLabel('隔离数量').fill('1');
    await createModal.getByLabel('隔离原因').fill('B88 E2E：外观划伤');
    await page.screenshot({ path: evidencePath('b88-quarantine-create.png') });
    await createModal.getByRole('button', { name: '确认隔离', exact: true }).click();

    const notice = page.getByText(/^已创建隔离票 .+。$/);
    await expect(notice).toBeVisible({ timeout: 15000 });
    const noticeText = (await notice.textContent())?.trim() || '';
    const match = noticeText.match(/^已创建隔离票 (.+)。$/);
    const createdTicketNo = match?.[1];
    expect(createdTicketNo, `无法从成功提示取出新票号：${noticeText}`).toBeTruthy();

    const createdTicket = await api.findTicketByNo(createdTicketNo);
    expect(createdTicket, `API 查不到新隔离票 ${createdTicketNo}`).toBeTruthy();
    expect(createdTicket.status).toBe('QUARANTINED');
    expect(Number(createdTicket.on_hand_quantity)).toBe(1);
    const sourceAfter = await api.getTicket(source.ticket_id);
    expect(Number(sourceAfter.on_hand_quantity)).toBe(Number(source.on_hand_quantity) - 1);
    metrics.createdTicket = {
      ticketNo: createdTicketNo,
      ticketId: createdTicket.ticket_id,
      status: createdTicket.status,
      onHand: createdTicket.on_hand_quantity,
    };
    metrics.sourceTicket.onHandAfter = sourceAfter.on_hand_quantity;
    await page.screenshot({ path: evidencePath('b88-quarantine-created.png') });

    await page.getByLabel('搜索票货').fill(createdTicketNo);
    await page
      .locator('.filter-bar')
      .getByLabel('状态', { exact: true })
      .selectOption('QUARANTINED');
    const newRow = ticketRow(page, createdTicketNo);
    await expect(newRow).toBeVisible({ timeout: 15000 });
    await expect(
      newRow.getByRole('button', { name: '合格回库', exact: true }),
    ).toBeVisible();
    await newRow.getByRole('button', { name: '合格回库', exact: true }).click();

    const releaseModal = page.locator('.modal').filter({
      has: page.getByRole('heading', {
        name: `隔离处置 · 合格回库 ${createdTicketNo}`,
        exact: true,
      }),
    });
    await expect(releaseModal).toBeVisible();
    const binSelect = releaseModal.getByLabel('目标库位');
    await expect
      .poll(async () => binSelect.locator('option').count(), { timeout: 10000 })
      .toBeGreaterThan(1);
    await binSelect.selectOption({ index: 1 });
    await releaseModal.getByLabel('处置原因').fill('B88 E2E：质检通过');
    await page.screenshot({ path: evidencePath('b88-quarantine-release.png') });
    await releaseModal.getByRole('button', { name: '确认回库', exact: true }).click();
    await expect(page.getByText('已合格回库。', { exact: true })).toBeVisible({
      timeout: 15000,
    });

    await expect.poll(
      async () => (await api.getTicket(createdTicket.ticket_id)).status,
      { timeout: 10000 },
    ).toBe('IN_STOCK');
    await expect(newRow).toHaveCount(0);
    metrics.createdTicket.statusAfterRelease = 'IN_STOCK';
    await page.screenshot({ path: evidencePath('b88-quarantine-released.png') });
    fs.writeFileSync(
      evidencePath('b88-quarantine-metrics.json'),
      JSON.stringify({ capturedAt: new Date().toISOString(), ...metrics }, null, 2),
    );
  } finally {
    await api.dispose();
  }
});

test('B88 无隔离区时给出友好提示且不改票货', async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
  const api = await createApi();
  const deactivated = await api.setQuarantineZonesActive(false);
  try {
    const tickets = await api.listTickets({ status: 'IN_STOCK' });
    const source = (tickets.items || []).find(
      (row) => Number(row.on_hand_quantity) > 1
        && Number(row.declared_quantity) > 1
        && Number(row.received_quantity) > 1,
    );
    expect(source, '需要一张在库数量大于 1 的 IN_STOCK 票货').toBeTruthy();
    const before = await api.getTicket(source.ticket_id);

    await openInventory(page);
    await page.getByLabel('搜索票货').fill(source.ticket_no);
    const sourceRow = ticketRow(page, source.ticket_no);
    await expect(sourceRow).toBeVisible({ timeout: 15000 });
    await sourceRow.getByRole('button', { name: '隔离', exact: true }).click();

    const createModal = page.locator('.modal').filter({
      has: page.getByRole('heading', {
        name: `创建隔离票 ${source.ticket_no}`,
        exact: true,
      }),
    });
    await expect(createModal).toBeVisible();
    await createModal.getByLabel('隔离数量').fill('1');
    await createModal.getByLabel('隔离原因').fill('B88 E2E：无隔离区');
    await createModal.getByRole('button', { name: '确认隔离', exact: true }).click();

    await expect(createModal.getByRole('alert')).toContainText(ZONE_MISSING_MESSAGE);
    await expect(createModal).toBeVisible();
    await page.screenshot({ path: evidencePath('b88-quarantine-no-zone.png') });

    const after = await api.getTicket(source.ticket_id);
    expect(after.status).toBe(before.status);
    expect(after.on_hand_quantity).toBe(before.on_hand_quantity);
    expect(after.pallet_count).toBe(before.pallet_count);

    fs.writeFileSync(
      evidencePath('b88-quarantine-nozone-metrics.json'),
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          ticketNo: source.ticket_no,
          deactivatedZoneIds: deactivated,
          expectedMessage: ZONE_MISSING_MESSAGE,
          statusBefore: before.status,
          statusAfter: after.status,
          onHandBefore: before.on_hand_quantity,
          onHandAfter: after.on_hand_quantity,
          palletCountBefore: before.pallet_count,
          palletCountAfter: after.pallet_count,
        },
        null,
        2,
      ),
    );
  } finally {
    if (deactivated.length > 0) {
      await api.setQuarantineZonesActive(true, deactivated);
    }
    await api.dispose();
  }
});

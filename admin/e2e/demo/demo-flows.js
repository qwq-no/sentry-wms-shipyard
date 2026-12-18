import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import { expect } from '@playwright/test';
import {
  FIXTURES,
  PNG_MIME,
  XLSX_MIME,
  inboundManifestVariant,
} from '../inbound-helpers.js';
import {
  beat,
  modalByHeading,
  sectionByHeading,
} from './demo-helpers.js';

// B89: reusable real-UI walkthrough actions for the recorded demo specs.
// Prerequisite data comes from the public HTTP API in beforeAll; every action
// below is a normal click/fill/submit against the admin SPA.

export async function gotoInbound(page) {
  await page.getByRole('link', { name: '船厂入库导入', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound$/);
  await expect(
    page.getByRole('heading', { name: '入库清单导入', exact: true }),
  ).toBeVisible();
}

export async function inboundUploadConfirm(page, tag) {
  const manifestNo = `IN-DEMO-${tag}`;
  await gotoInbound(page);
  await page.getByLabel('入库清单号（可选）').fill(manifestNo);
  await page.locator('#shipyard-inbound-file').setInputFiles({
    name: `demo-${tag}.xlsx`,
    mimeType: XLSX_MIME,
    buffer: inboundManifestVariant(tag),
  });
  await page.getByRole('button', { name: '识别入库清单', exact: true }).click();
  await expect(
    page.locator('.shipyard-notice').filter({ hasText: '已识别' }),
  ).toBeVisible();
  const preview = sectionByHeading(page, '入库清单预览');
  await expect(preview).toContainText(manifestNo);
  await expect(preview).toContainText('已解析');
  await beat(page, 500);
  await preview.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect(
    page.locator('.shipyard-notice').filter({
      hasText: `入库清单 ${manifestNo} 已确认导入。`,
    }),
  ).toBeVisible();
  await expect(preview).toContainText('已确认');
  await expect(page.locator('.shipyard-tickets')).toBeVisible();
  await beat(page, 500);
  return manifestNo;
}

export async function gotoAcceptance(page) {
  await page.getByRole('link', { name: '到货验收单', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-acceptance$/);
  await expect(
    page.getByRole('heading', { name: '到货验收单复核', exact: true }),
  ).toBeVisible();
}

export async function acceptanceUploadRealImage(page, tag) {
  await gotoAcceptance(page);
  const uploadSection = sectionByHeading(page, '上传到货验收单');
  const bytes = Buffer.concat([
    fs.readFileSync(FIXTURES.acceptanceImage),
    Buffer.from(`B89-DEMO-${tag}`),
  ]);
  const fileName = `acceptance-${tag}.png`;
  await page.getByLabel('验收单图片').setInputFiles({
    name: fileName,
    mimeType: PNG_MIME,
    buffer: bytes,
  });
  await expect(uploadSection).toContainText(`已选择：${fileName}`);
  const responsePromise = page.waitForResponse(
    (response) => response.url().includes('/api/shipyard/inbound/acceptance-sheets')
      && response.request().method() === 'POST',
  );
  await uploadSection
    .getByRole('button', { name: '上传验收单', exact: true })
    .click();
  const response = await responsePromise;
  await expect(response.status()).toBe(201);
  const uploaded = await response.json();
  await expect(
    page.locator('.shipyard-notice').filter({ hasText: '验收单已上传。' }),
  ).toBeVisible();
  const result = sectionByHeading(page, '上传结果');
  await expect(result).toContainText('识别成功');
  await expect(result).toContainText('DN-559368D6');
  await beat(page, 700);
  return uploaded;
}

function acceptanceListSection(page) {
  return sectionByHeading(page, '到货验收单');
}

export async function acceptanceOpenDiff(page, marker) {
  await gotoAcceptance(page);
  const row = acceptanceListSection(page)
    .locator('tbody tr')
    .filter({ hasText: marker });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  const modal = modalByHeading(page, `验收单 ${marker}`);
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: '对比入库清单', exact: true }).click();
  const panel = modal.locator('section[aria-label="与入库清单差异"]');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('acceptance-diff-totals')).toBeVisible();
  await beat(page, 700);
  return { modal, panel };
}

export async function acceptanceCloseException(page, manifestNo, note) {
  await gotoAcceptance(page);
  const section = sectionByHeading(page, '收货差异单');
  const row = section.locator('tbody tr').filter({ hasText: manifestNo });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.getByRole('button', { name: '关闭差异单', exact: true }).click();
  const modal = modalByHeading(page, `关闭差异单 ${manifestNo}`);
  await expect(modal).toBeVisible();
  await modal.getByRole('radio', { name: '已接受', exact: true }).check();
  await modal.getByLabel('备注（可选）').fill(note);
  await modal.getByRole('button', { name: '确认关闭', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(
    page.locator('.shipyard-notice').filter({ hasText: '差异单已关闭。' }),
  ).toBeVisible();
  await expect(row).toContainText('已关闭');
  await beat(page, 400);
}

export async function gotoInventory(page) {
  await page.getByRole('link', { name: '船厂库存看板', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await expect(
    page.getByRole('heading', { name: '船厂库存看板', exact: true }),
  ).toBeVisible();
}

export function ticketRow(page, ticketNo) {
  return page
    .locator('section.shipyard-ticket-list tbody tr')
    .filter({ hasText: ticketNo })
    .first();
}

export async function resetInventoryFilters(page) {
  const search = page.getByLabel('搜索票货');
  const filter = page.locator('.filter-bar');
  await search.fill('');
  await filter.getByRole('textbox', { name: '船号', exact: true }).fill('');
  await filter.getByLabel('状态', { exact: true }).selectOption('');
  await filter.getByLabel('区域', { exact: true }).selectOption('');
  const temp = filter.getByLabel('只看临时存放', { exact: true });
  if (await temp.isChecked()) await temp.uncheck();
}

export async function inventoryOpenTicket(page, ticketNo) {
  await gotoInventory(page);
  await resetInventoryFilters(page);
  await page.getByLabel('搜索票货').fill(ticketNo);
  const row = ticketRow(page, ticketNo);
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.click();
  const detail = modalByHeading(page, `票货 ${ticketNo}`);
  await expect(detail).toBeVisible();
  return detail;
}

export async function inventorySplit(page, ticketNo, suffix, reason) {
  const detail = await inventoryOpenTicket(page, ticketNo);
  await detail.getByRole('button', { name: '拆票', exact: true }).click();
  const modal = modalByHeading(page, `拆票 ${ticketNo}`);
  await expect(modal).toBeVisible();
  await modal.getByLabel(`选择托 ${suffix}`, { exact: true }).check();
  await modal.getByLabel('拆票原因').fill(reason);
  await modal.getByRole('button', { name: '确认拆票', exact: true }).click();
  await expect(detail.getByText(/已拆票：新票/)).toBeVisible({ timeout: 15_000 });
  await beat(page, 500);
  await detail.locator('.modal-close').click();
  await expect(detail).toHaveCount(0);
}

export async function inventoryMove(page, ticketNo, targetBinId, reason) {
  const detail = await inventoryOpenTicket(page, ticketNo);
  await detail.getByRole('button', { name: '改派区域', exact: true }).click();
  const modal = modalByHeading(page, `改派票货 ${ticketNo}`);
  await expect(modal).toBeVisible();
  const binSelect = modal.getByLabel('目标库位');
  await expect
    .poll(async () => binSelect.locator('option').count(), { timeout: 10_000 })
    .toBeGreaterThan(1);
  await binSelect.selectOption(String(targetBinId));
  await modal.getByLabel('改派原因').fill(reason);
  await modal.getByRole('button', { name: '确认改派', exact: true }).click();
  await expect(detail.getByText('改派成功', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await beat(page, 500);
  await detail.locator('.modal-close').click();
  await expect(detail).toHaveCount(0);
}

export async function inventoryQuarantineCycle(page, ticketNo, reason) {
  await inventoryOpenTicket(page, ticketNo);
  const detail = modalByHeading(page, `票货 ${ticketNo}`);
  await detail.locator('.modal-close').click();
  await expect(detail).toHaveCount(0);
  const row = ticketRow(page, ticketNo);
  await row.getByRole('button', { name: '隔离', exact: true }).click();
  const createModal = modalByHeading(
    page,
    `创建隔离票 ${ticketNo}`,
  );
  await expect(createModal).toBeVisible();
  await createModal.getByLabel('隔离数量').fill('1');
  await createModal.getByLabel('隔离原因').fill(reason);
  await beat(page, 400);
  await createModal.getByRole('button', { name: '确认隔离', exact: true }).click();
  const createdNotice = page.locator('.shipyard-notice').filter({
    hasText: /已创建隔离票 /,
  });
  await expect(createdNotice).toBeVisible({ timeout: 15_000 });
  const noticeText = (await createdNotice.textContent()) || '';
  const match = noticeText.match(/已创建隔离票 (.+?)。/);
  expect(match, `无法从提示中读取新隔离票号：${noticeText}`).toBeTruthy();
  const newTicketNo = match[1];
  await expect(createModal).toHaveCount(0);

  await resetInventoryFilters(page);
  await page.locator('.filter-bar').getByLabel('状态', { exact: true })
    .selectOption('QUARANTINED');
  await page.getByLabel('搜索票货').fill(newTicketNo);
  const quarantineRow = ticketRow(page, newTicketNo);
  await expect(quarantineRow).toBeVisible({ timeout: 15_000 });
  await quarantineRow.getByRole('button', { name: '合格回库', exact: true })
    .click();
  const releaseModal = modalByHeading(
    page,
    `隔离处置 · 合格回库 ${newTicketNo}`,
  );
  await expect(releaseModal).toBeVisible();
  const binSelect = releaseModal.getByLabel('目标库位');
  await expect
    .poll(async () => binSelect.locator('option').count(), { timeout: 10_000 })
    .toBeGreaterThan(1);
  await binSelect.selectOption({ index: 1 });
  await releaseModal.getByLabel('处置原因').fill(`${reason}（合格回库）`);
  await releaseModal.getByRole('button', { name: '确认回库', exact: true })
    .click();
  await expect(page.getByText('已合格回库。', { exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await beat(page, 500);
  await resetInventoryFilters(page);
  return newTicketNo;
}

export async function inventoryCreateCount(page, zoneId, zoneLabel, note, expected) {
  await gotoInventory(page);
  await page.getByRole('button', { name: '发起盘点', exact: true }).click();
  const modal = modalByHeading(page, '发起盘点');
  await expect(modal).toBeVisible();
  await modal.getByLabel('盘点区域').selectOption(String(zoneId));
  await modal.getByLabel('备注').fill(note);
  await modal.getByRole('button', { name: '创建盘点单', exact: true }).click();
  const countModal = modalByHeading(page, `盘点单 ${zoneLabel}`);
  await expect(countModal).toBeVisible({ timeout: 15_000 });
  const input = countModal.locator('input[aria-label^="实盘数量"]').first();
  await expect(input).toBeVisible();
  await input.fill(String(expected));
  await countModal.getByRole('button', { name: '保存实盘', exact: true }).click();
  await expect(countModal.getByText('实盘数已保存。', { exact: true }))
    .toBeVisible({ timeout: 15_000 });
  await beat(page, 400);
  await countModal.getByRole('button', { name: '提交复核', exact: true }).click();
  await expect(
    countModal.getByText('已提交复核，明细已锁定。', { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await beat(page, 500);
  await countModal.locator('.modal-close').click();
  await expect(countModal).toHaveCount(0);
}

export async function gotoOutbound(page) {
  await page.getByRole('link', { name: '船厂正式出库', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-outbound$/);
  await expect(
    page.getByRole('heading', { name: '导入正式出库清单', exact: true }),
  ).toBeVisible();
}

export async function openManifestPreview(page, manifestNo) {
  await page.getByRole('tab', { name: '出库清单', exact: true }).click();
  const formal = sectionByHeading(page, '导入正式出库清单');
  const row = formal.locator('tbody tr').filter({ hasText: manifestNo });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByRole('button', { name: '查看', exact: true }).click();
  const heading = page.getByRole('heading', {
    name: `正式出库清单预览 · ${manifestNo}`,
    exact: true,
  });
  await expect(heading).toBeVisible({ timeout: 15_000 });
  return heading.locator('xpath=ancestor::section[1]');
}

export async function outboundCreateManual(page, ticket, shipmentNo) {
  await gotoOutbound(page);
  await page.getByRole('button', { name: '手工出库单', exact: true }).click();
  const modal = modalByHeading(page, '新建手工出库单');
  await expect(modal).toBeVisible();
  await modal.getByLabel('船厂出货单号', { exact: true }).fill(shipmentNo);
  const values = [
    ['船号 1', ticket.ship_no],
    ['工程号 1', ticket.engineering_no],
    ['制作图号 1', ticket.production_drawing_no],
    ['厂家 1', ticket.manufacturer_name],
    ['物料编码 1', ticket.material_code],
    ['品名 1', ticket.item_name],
    ['规格 1', ticket.item_spec],
    ['需求数量 1', ticket.on_hand_quantity],
    ['单位 1', ticket.unit || '件'],
    ['预计托盘数 1', ticket.pallet_count],
  ];
  for (const [label, value] of values) {
    await modal.getByLabel(label, { exact: true }).fill(value == null ? '' : String(value));
  }
  await beat(page, 500);
  await modal.getByRole('button', { name: '提交', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('.shipyard-notice')).toContainText('已创建。');
  const previewHeading = page.getByRole('heading', {
    name: /^正式出库清单预览 · /,
  });
  await expect(previewHeading).toBeVisible({ timeout: 15_000 });
  const manifestNo = (await previewHeading.textContent())
    .replace('正式出库清单预览 · ', '')
    .trim();
  await beat(page, 500);
  return manifestNo;
}

export async function outboundConfirm(page, manifestNo) {
  const preview = await openManifestPreview(page, manifestNo);
  await beat(page, 400);
  await preview
    .getByRole('button', { name: '确认并生成正式出库单', exact: true })
    .click();
  await expect(page.locator('.shipyard-notice')).toContainText('已生成，共');
  const detailHeading = page.getByRole('heading', { name: /^正式出库单 · / });
  await expect(detailHeading).toBeVisible({ timeout: 15_000 });
  const orderNo = (await detailHeading.textContent())
    .replace('正式出库单 · ', '')
    .trim();
  await beat(page, 600);
  return { orderNo, preview };
}

export async function outboundChange(page, parentManifestNo, reason) {
  const existingDetail = page.getByRole('dialog', { name: /^正式出库单 · / });
  if (await existingDetail.count()) {
    await existingDetail.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(existingDetail).toHaveCount(0);
  }
  const preview = await openManifestPreview(page, parentManifestNo);
  await preview.getByRole('button', { name: '生成变更单', exact: true }).click();
  const modal = modalByHeading(page, '生成变更单');
  await expect(modal).toBeVisible();
  await modal.getByLabel('变更原因', { exact: true }).fill(reason);
  await modal.getByLabel('需求数量 1', { exact: true }).fill('2');
  await modal.getByRole('button', { name: '提交变更单', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('.shipyard-notice')).toContainText('已生成变更单');
  await expect(
    page.getByRole('heading', { name: /^正式出库清单预览 · / }),
  ).toBeVisible({ timeout: 15_000 });
  await beat(page, 700);
}

export async function openOrderDetail(page, orderNo) {
  const existingDetail = page.getByRole('dialog', { name: /^正式出库单 · / });
  if (await existingDetail.count()) {
    await existingDetail.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(existingDetail).toHaveCount(0);
  }
  await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();
  const orders = sectionByHeading(page, '正式出库任务与装车');
  const row = orders.locator('tbody tr').filter({ hasText: orderNo });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.getByRole('button', { name: '查看任务', exact: true }).click();
  const heading = page.getByRole('heading', {
    name: `正式出库单 · ${orderNo}`,
    exact: true,
  });
  await expect(heading).toBeVisible({ timeout: 15_000 });
  return heading.locator('xpath=ancestor::*[@role="dialog"][1]');
}

export async function outboundUnload(page, orderNo, reason) {
  const detail = await openOrderDetail(page, orderNo);
  await detail.getByRole('button', { name: '撤销装车', exact: true }).click();
  const modal = modalByHeading(page, '撤销装车');
  await expect(modal).toBeVisible();
  await modal.getByLabel('撤销原因', { exact: true }).fill(reason);
  await beat(page, 400);
  await modal.getByRole('button', { name: '确认撤销装车', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('.shipyard-notice')).toContainText(
    '装车已撤销，单据回到已出库。',
  );
  await beat(page, 600);
  await detail.locator('.modal-footer')
    .getByRole('button', { name: '关闭', exact: true }).click();
  await expect(detail).toHaveCount(0);
}

export async function walkReports(page) {
  const tabs = [
    ['今日收货', 'report-section-receiving'],
    ['未到货', 'report-section-undelivered'],
    ['今日出库', 'report-section-outbound'],
    ['按船号库存', 'report-section-by-ship'],
    ['未关闭差异单', 'report-section-aging'],
    ['盘点与质量', 'report-section-count-quality'],
  ];
  await page.getByRole('link', { name: '船厂报表', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-reports$/);
  for (const [label, testId] of tabs) {
    const tab = page.getByRole('button', { name: label, exact: true });
    await tab.click();
    await expect(tab).toHaveClass(/active/);
    await expect(page.getByTestId(testId)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await beat(page, 250);
  }
}

export async function gotoAudit(page) {
  await page.getByRole('link', { name: '审计日志', exact: true }).click();
  await expect(page).toHaveURL(/\/audit-log$/);
  await expect(
    page.getByRole('heading', { name: '审计日志', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '商品历史', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('option', { name: '票货收货', exact: true }),
  ).toHaveCount(1);
  await beat(page, 500);
}

export async function gotoUsers(page) {
  await page.getByRole('link', { name: '用户', exact: true }).click();
  await expect(page).toHaveURL(/\/users$/);
  await expect(page.getByRole('heading', { name: '用户', exact: true }))
    .toBeVisible();
  await beat(page, 500);
}

export async function gotoBaseData(page) {
  await page.getByRole('link', { name: '基础数据', exact: true }).click();
  await expect(page).toHaveURL(/\/data\/warehouses$/);
  const tabs = page.locator('.data-tabs');
  for (const [tabName, headingName] of [
    ['仓库', '仓库'],
    ['库位', '库位'],
    ['区域', '区域'],
  ]) {
    await tabs.getByRole('link', { name: tabName, exact: true }).click();
    await expect(
      page.getByRole('heading', { name: headingName, exact: true }),
    ).toBeVisible();
    await beat(page, 300);
  }
}

export async function gotoSettings(page) {
  await page.getByRole('link', { name: '船号与区域配置', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-settings$/);
  await expect(
    page.getByRole('heading', {
      name: '全局船号 / 工程号 / 制作图绑定',
      exact: true,
    }),
  ).toBeVisible();
  await beat(page, 500);
}

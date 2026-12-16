import { test, expect } from '@playwright/test';
import {
  beat,
  capture,
  loginUi,
  saveVideo,
  sectionByHeading,
} from './demo-helpers.js';

test.afterEach(async ({ page }, testInfo) => {
  await saveVideo(page, testInfo);
});

test('03-readonly-权限', async ({ page }) => {
  for (const role of ['outbound', 'viewer']) {
    await loginUi(page, role);
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: '船厂库存看板', exact: true }))
      .toBeVisible();
    await expect(page.getByRole('link', { name: '船厂正式出库', exact: true }))
      .toBeVisible();
    await expect(page.getByRole('link', { name: '船厂报表', exact: true }))
      .toHaveCount(0);
    await expect(page.getByRole('link', { name: '基础数据', exact: true }))
      .toHaveCount(0);
    await expect(page.getByRole('link', { name: '用户', exact: true }))
      .toHaveCount(0);

    const list = page.locator('section.shipyard-ticket-list');
    await expect(list.getByRole('heading', { name: '票货列表', exact: true }))
      .toBeVisible();
    await expect(list.locator('thead input[type="checkbox"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '批量改派库位', exact: true }))
      .toHaveCount(0);
    await expect(page.getByRole('button', { name: '发起盘点', exact: true }))
      .toHaveCount(0);
    await expect(page.getByRole('button', { name: '隔离', exact: true }))
      .toHaveCount(0);
    await beat(page, 600);
    await capture(page, `b89-demo-03-${role}-inventory.png`);

    const firstTicketRow = list.locator('tbody tr').first();
    await expect(firstTicketRow).toBeVisible({ timeout: 15_000 });
    await firstTicketRow.click();
    const detail = page.locator('.modal').filter({
      has: page.getByRole('heading', { name: /^票货 / }),
    });
    await expect(detail).toBeVisible();
    await expect(detail.getByRole('button', { name: '拆票', exact: true }))
      .toHaveCount(0);
    await expect(detail.getByRole('button', { name: '改派区域', exact: true }))
      .toHaveCount(0);
    await beat(page, 500);
    await detail.locator('.modal-close').click();
    await expect(detail).toHaveCount(0);

    await page.getByRole('link', { name: '船厂正式出库', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-outbound$/);
    await expect(
      page.getByRole('heading', { name: '船厂正式出库', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.shipyard-dropzone')).toHaveCount(0);
    await expect(page.locator('#shipyard-formal-outbound-file')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '识别并匹配库存', exact: true }))
      .toHaveCount(0);
    await expect(page.getByRole('button', { name: '手工出库单', exact: true }))
      .toHaveCount(0);

    const formal = sectionByHeading(page, '导入正式出库清单');
    const firstRow = formal.locator('tbody tr').first();
    await expect(firstRow).toBeVisible({ timeout: 15_000 });
    await firstRow.getByRole('button', { name: '查看', exact: true }).click();
    const previewHeading = page.getByRole('heading', {
      name: /^正式出库清单预览 · /,
    });
    await expect(previewHeading).toBeVisible({ timeout: 15_000 });
    const preview = previewHeading.locator('xpath=ancestor::section[1]');
    await expect(
      preview.getByRole('button', { name: '确认并生成正式出库单', exact: true }),
    ).toHaveCount(0);
    await expect(preview.getByRole('link', { name: '下载原文件', exact: true }))
      .toBeVisible();
    await beat(page, 700);
    await capture(page, `b89-demo-03-${role}-outbound.png`);

    await page.goto('/items');
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();
    await beat(page, 400);
  }
});

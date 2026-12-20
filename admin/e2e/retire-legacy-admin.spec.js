import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import { createConfirmedManifestByApi, uniqueTag } from './inbound-helpers.js';

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/116',
);

test('F116 旧入库入口与旧统计下线，工作台/报表/库存/入库/区域/审计对齐新契约', async ({ page }) => {
  const tag = uniqueTag('f116');
  const manifestNo = `IN-F116-${tag}`;
  const api = await createApi('manager');
  try {
    await createConfirmedManifestByApi(api, { marker: `${tag}-manifest`, manifestNo });
  } finally {
    await api.dispose();
  }

  await loginAs(page, 'admin');
  await expect(page).toHaveURL(/\/shipyard-workbench$/);

  const sidebar = page.locator('nav.sidebar');
  await expect(sidebar.getByRole('link', { name: '到货验收单', exact: true }))
    .toHaveCount(0);
  await expect(sidebar.getByRole('link', { name: '入库分配确认', exact: true }))
    .toBeVisible();
  await expect(sidebar.getByRole('link', { name: '入库异常处理', exact: true }))
    .toBeVisible();

  await page.goto('/shipyard-acceptance');
  await expect(page).toHaveURL(/\/shipyard-workbench$/);

  // F100 quick links now expose the two-stage entries, not acceptance.
  await page.getByRole('button', { name: '展开明细', exact: true }).click();
  const detail = page.getByTestId('workbench-exception-detail');
  await expect(detail).toContainText('入库异常');
  await expect(detail).toContainText('撤销中');
  await expect(detail).not.toContainText('收货差异');
  await expect(detail).not.toContainText('隔离票数');
  await expect(page.getByRole('link', { name: '到货验收', exact: true }))
    .toHaveCount(0);
  const shortcuts = page.getByTestId('workbench-shortcuts');
  await expect(shortcuts.getByRole('link', { name: '入库分配确认', exact: true }))
    .toHaveAttribute('href', '/shipyard-inbound-batches');
  await expect(shortcuts.getByRole('link', { name: '入库异常处理', exact: true }))
    .toHaveAttribute('href', '/shipyard-inbound-exceptions');

  // Reports expose the new inbound exception wording, not the retired aging tab.
  await page.getByRole('link', { name: '船厂报表', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-reports$/);
  await expect(page.getByText('未处理入库异常', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '未关闭差异单', exact: true }))
    .toHaveCount(0);
  await expect(page.getByTestId('report-section-aging')).toHaveCount(0);
  await page.getByRole('button', { name: '盘点与质量', exact: true }).click();
  await expect(page.getByTestId('report-quality').getByText('错件次数', { exact: true }))
    .toHaveCount(0);
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '116-reports-1440x900.png') });

  // Inventory keeps query/move/count and drops split/quarantine entry points.
  await page.getByRole('link', { name: '船厂库存看板', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  const listSection = page.locator('section.shipyard-ticket-list');
  await expect(listSection.locator('tbody tr').first()).toBeVisible({
    timeout: 15000,
  });
  await expect(
    listSection.getByRole('columnheader', { name: '隔离处置', exact: true }),
  ).toHaveCount(0);
  for (const name of ['隔离', '合格回库', '退厂', '拆票']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await expect(page.getByLabel('状态', { exact: true }))
    .not.toContainText('隔离待检');
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '116-inventory-1440x900.png') });

  // Inbound keeps manifest upload/preview/confirm and ticket viewing, without
  // the retired pallet-plan / shortage buttons and columns.
  await page.getByRole('link', { name: '船厂入库导入', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound$/);
  const manifestSection = page
    .getByRole('heading', { name: '入库清单', exact: true })
    .locator('xpath=ancestor::section[1]');
  const manifestRow = manifestSection.locator('tbody tr')
    .filter({ hasText: manifestNo })
    .first();
  await expect(manifestRow).toBeVisible({ timeout: 15000 });
  await manifestRow.click();
  await expect(page.getByRole('heading', { name: '入库清单预览', exact: true }))
    .toBeVisible();
  const tickets = page.locator('.shipyard-tickets');
  await expect(tickets).toBeVisible();
  for (const header of ['托盘数', '预计托盘', '缺件状态', '操作']) {
    await expect(tickets.getByRole('columnheader', { name: header, exact: true }))
      .toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: '维护预计托盘', exact: true }))
    .toHaveCount(0);
  await expect(page.getByRole('button', { name: '报送缺件', exact: true }))
    .toHaveCount(0);
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '116-inbound-1440x900.png') });

  // Zones no longer offer the retired QUARANTINE type.
  await page.goto('/data/zones');
  await expect(page.getByRole('heading', { name: '区域', exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: '新建区域', exact: true }).click();
  const zoneType = page.locator('.modal').getByLabel('类型', { exact: true });
  await expect(zoneType.locator('option[value="QUARANTINE"]')).toHaveCount(0);
  await page.locator('.modal').getByRole('button', { name: '取消', exact: true })
    .click();

  // Audit drops legacy action labels while keeping the new flow labels.
  await page.getByRole('link', { name: '审计日志', exact: true }).click();
  await expect(page).toHaveURL(/\/audit-log$/);
  await expect(page.getByRole('option', { name: '处置入库异常', exact: true }))
    .toHaveCount(1);
  for (const name of ['票货收货', '票货隔离', '隔离处理完成', '拆票', '修正验收单']) {
    await expect(page.getByRole('option', { name, exact: true }))
      .toHaveCount(0);
  }
});

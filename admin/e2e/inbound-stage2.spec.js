import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  STAGE2_LONG_ITEM,
  STAGE2_LONG_SPEC,
  assignStage2Scan,
  createStage2Fixture,
  getStage2BatchByApi,
  uploadStage2Scan,
} from './inbound-stage2-helpers.js';
import { uniqueTag } from './inbound-helpers.js';

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/125',
);
const STAGE2_LINK = '入库分配确认';

async function gotoStage2(page) {
  await loginAs(page, 'manager');
  await page.locator('nav.sidebar')
    .getByRole('link', { name: STAGE2_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound-batches$/);
  await expect(
    page.getByRole('heading', { name: '入库分配/确认', exact: true }),
  ).toBeVisible();
}

async function chooseCandidate(page, card, listTestId, ticketNo) {
  await card.getByLabel('处理方式').selectOption('NORMAL');
  const list = page.getByTestId(listTestId);
  await expect(list).toBeVisible();
  const option = list.locator('.inbound-candidate-option').filter({ hasText: ticketNo });
  await expect(option).toHaveCount(1);
  await option.locator('input[type="radio"]').check();
}

async function expandPallet(page, scanId) {
  const row = page.getByTestId(`inbound-stage2-scan-${scanId}`);
  await row.getByTestId(`inbound-stage2-expand-${scanId}`).click();
  await expect(row.getByTestId(`inbound-stage2-detail-row-${scanId}`)).toBeVisible();
  return row;
}

async function collectPageMetrics(page) {
  return page.evaluate(() => {
    const rectOf = (selector) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        left: Math.round(rect.left),
        right: Math.round(rect.right),
      };
    };
    const batchList = document.querySelector('.inbound-batch-list');
    const detailPanel = document.querySelector('.inbound-stage2-detail-panel');
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      horizontalOverflow: document.documentElement.scrollWidth
        > document.documentElement.clientWidth + 1,
      layout: rectOf('.inbound-stage2-layout'),
      batchList: batchList
        ? {
          ...rectOf('.inbound-batch-list'),
          clientWidth: batchList.clientWidth,
          scrollWidth: batchList.scrollWidth,
          cards: batchList.querySelectorAll('.inbound-batch-card').length,
        }
        : null,
      detailPanel: detailPanel
        ? {
          ...rectOf('.inbound-stage2-detail-panel'),
          clientWidth: detailPanel.clientWidth,
          scrollWidth: detailPanel.scrollWidth,
        }
        : null,
      scanCards: [...document.querySelectorAll('.inbound-pallet-row')].map((element) => {
        const rect = element.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      }),
      expandedDetails: [...document.querySelectorAll('.inbound-pallet-detail')].map(
        (element) => ({
          clientWidth: element.clientWidth,
          scrollWidth: element.scrollWidth,
        }),
      ),
      batchToolbar: rectOf('.inbound-batch-toolbar'),
      candidateLists: [...document.querySelectorAll('.inbound-candidate-list')].map(
        (element) => ({
          options: element.querySelectorAll('.inbound-candidate-option').length,
          clientWidth: element.clientWidth,
          scrollWidth: element.scrollWidth,
          maxHeight: window.getComputedStyle(element).maxHeight,
        }),
      ),
    };
  });
}

async function collectModalMetrics(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('.modal');
    if (!modal) return null;
    const rect = modal.getBoundingClientRect();
    const body = modal.querySelector('.modal-body');
    return {
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      bodyClientHeight: body?.clientHeight ?? null,
      bodyScrollHeight: body?.scrollHeight ?? null,
    };
  });
}

test('T01 阶段2正常链路：页面分配两托→最终确认→结果只读并回读一致', async ({ page }) => {
  const tag = uniqueTag('f104a');
  const api = await createApi('manager');
  try {
    const fixture = await createStage2Fixture(api, { tag });
    const ticket1 = fixture.ticketForLine('MAT-F104-LONG-001', 6);
    const ticket2 = fixture.ticketForLine('MAT-F104-LONG-002', 4);
    const scan1 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-1',
      quantity: 6,
      marker: `${tag}-1`,
    });
    const scan2 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-2',
      quantity: 4,
      marker: `${tag}-2`,
    });

    await gotoStage2(page);
    const batchCard = page.getByTestId(`inbound-stage2-batch-${fixture.batchId}`);
    await expect(batchCard).toContainText(fixture.manifestNo);
    await expect(batchCard).toContainText('2 托');
    await batchCard.click();

    const card1 = await expandPallet(page, scan1.scan_id);
    const card2 = page.getByTestId(`inbound-stage2-scan-${scan2.scan_id}`);
    await expect(card1).toBeVisible();
    await expect(card1).toContainText('OCR 后缀 1-1');
    await expect(card1).toContainText('实际件数：6');
    await expect(page.getByTestId('inbound-stage2-finalize-open')).toBeDisabled();

    await chooseCandidate(
      page,
      card1,
      `inbound-stage2-candidates-${scan1.scan_id}`,
      ticket1.ticket_no,
    );
    const list1 = card1.getByTestId(`inbound-stage2-candidates-${scan1.scan_id}`);
    await expect(list1).toContainText(STAGE2_LONG_ITEM);
    await expect(list1).toContainText(STAGE2_LONG_SPEC);
    await expect(list1).toContainText('同特征');
    await card1.getByLabel('实际库位').selectOption(String(fixture.binId));
    await card1.getByRole('button', { name: '保存归属与分类', exact: true }).click();
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '托盘 1-1 的归属与分类已保存。' }),
    ).toBeVisible();

    await expandPallet(page, scan2.scan_id);
    await chooseCandidate(
      page,
      card2,
      `inbound-stage2-candidates-${scan2.scan_id}`,
      ticket2.ticket_no,
    );
    await card2.getByLabel('实际库位').selectOption(String(fixture.binId));
    await card2.getByRole('button', { name: '保存归属与分类', exact: true }).click();
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '托盘 1-2 的归属与分类已保存。' }),
    ).toBeVisible();

    const finalizeButton = page.getByTestId('inbound-stage2-finalize-open');
    await expect(finalizeButton).toBeEnabled();
    await finalizeButton.click();
    const modal = page.getByRole('dialog');
    const preview = modal.getByTestId('inbound-stage2-preview');
    await expect(modal).toBeVisible();
    await expect(preview).toContainText('扫描托盘合计 2');
    await expect(preview).toContainText('合格 2 托 / 10 件');
    await expect(preview).toContainText('本批票货（2）');
    await expect(preview).toContainText(ticket1.ticket_no);
    await expect(preview).toContainText(ticket2.ticket_no);
    await expect(preview).toContainText(STAGE2_LONG_ITEM);

    await modal.getByRole('button', { name: '确认入账', exact: true }).click();
    const result = page.getByTestId('inbound-stage2-result');
    await expect(result).toBeVisible();
    await expect(result).toContainText('票货 2 · 托盘 2');
    await expect(result).toContainText('合格托盘入账（2）');
    await expect(result).toContainText(ticket1.ticket_no);
    await expect(result).toContainText(ticket2.ticket_no);
    await expect(page.locator('[data-testid^="inbound-stage2-save-"]')).toHaveCount(0);
    await expect(page.getByTestId('inbound-stage2-finalize-open')).toHaveCount(0);

    const detail = await getStage2BatchByApi(api, fixture.batchId);
    expect(detail.batch.status).toBe('FINALIZED');
    expect(detail.batch.finalization_result.tickets).toHaveLength(2);
    expect(detail.batch.finalization_result.pallets).toHaveLength(2);
    expect(
      detail.batch.finalization_result.tickets.every((row) => row.status === 'IN_STOCK'),
    ).toBe(true);
  } finally {
    await api.dispose();
  }
});

test('T02 阶段2排版：1440/1280 列表/详情/分配/确认无横向滚动并记录指标', async ({ page }) => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const tag = uniqueTag('f104b');
  const api = await createApi('manager');
  try {
    const fixture = await createStage2Fixture(api, { tag });
    const ticket1 = fixture.ticketForLine('MAT-F104-LONG-001', 6);
    const ticket2 = fixture.ticketForLine('MAT-F104-LONG-002', 4);
    const ticket3 = fixture.ticketForLine('MAT-F104-LONG-001', 2);
    const scan1 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '123456789-987654321',
      quantity: 6,
      marker: `${tag}-1`,
    });
    const scan2 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-2',
      quantity: 4,
      marker: `${tag}-2`,
    });
    const scan3 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-3',
      quantity: 2,
      marker: `${tag}-3`,
    });
    for (const [scan, ticket, quantity] of [
      [scan1, ticket1, 6],
      [scan2, ticket2, 4],
      [scan3, ticket3, 2],
    ]) {
      await assignStage2Scan(api, {
        batchId: fixture.batchId,
        scanId: scan.scan_id,
        ticketId: ticket.ticket_id,
        quantity,
        binId: fixture.binId,
      });
    }

    await gotoStage2(page);
    await page.getByTestId(`inbound-stage2-batch-${fixture.batchId}`).click();
    await expect(page.getByTestId(`inbound-stage2-scan-${scan1.scan_id}`)).toBeVisible();

    const measurements = [];
    for (const size of [
      { width: 1440, height: 900, label: '1440x900' },
      { width: 1280, height: 800, label: '1280x800' },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.evaluate(() => window.scrollTo(0, 0));
      const compactMetrics = await collectPageMetrics(page);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `125-compact-${size.label}.png`),
      });
      expect(compactMetrics.horizontalOverflow).toBe(false);
      expect(compactMetrics.scanCards).toHaveLength(3);
      expect(compactMetrics.scanCards.every((row) => row.height <= 160)).toBe(true);
      expect(compactMetrics.candidateLists).toHaveLength(0);

      const firstRow = await expandPallet(page, scan1.scan_id);
      await expect(firstRow).toContainText('123456789-987654321');
      await expect(
        page.getByTestId(`inbound-stage2-candidates-${scan1.scan_id}`),
      ).toBeVisible();
      const pageMetrics = await collectPageMetrics(page);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `125-expanded-${size.label}.png`),
      });

      await page.getByTestId('inbound-stage2-finalize-open').click();
      const modal = page.getByRole('dialog');
      await expect(modal).toBeVisible();
      const modalMetrics = await collectModalMetrics(page);
      await expect(modal.getByTestId('inbound-stage2-preview')).toContainText(
        '本批票货（3）',
      );
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `125-confirm-${size.label}.png`),
      });
      measurements.push({
        viewport: size.label,
        compact: compactMetrics,
        expanded: pageMetrics,
        modal: modalMetrics,
      });

      expect(pageMetrics.horizontalOverflow).toBe(false);
      expect(pageMetrics.batchList.scrollWidth).toBeLessThanOrEqual(
        pageMetrics.batchList.clientWidth + 1,
      );
      expect(pageMetrics.detailPanel.scrollWidth).toBeLessThanOrEqual(
        pageMetrics.detailPanel.clientWidth + 1,
      );
      expect(pageMetrics.batchToolbar).not.toBeNull();
      expect(pageMetrics.expandedDetails).toHaveLength(1);
      expect(
        pageMetrics.expandedDetails.every(
          (detail) => detail.scrollWidth <= detail.clientWidth + 1,
        ),
      ).toBe(true);
      expect(pageMetrics.scanCards).toHaveLength(3);
      expect(pageMetrics.candidateLists).toHaveLength(1);
      expect(pageMetrics.candidateLists.every((list) => list.options === 3)).toBe(true);
      expect(modalMetrics).not.toBeNull();
      expect(modalMetrics.left).toBeGreaterThanOrEqual(0);
      expect(modalMetrics.right).toBeLessThanOrEqual(size.width);

      await modal.getByRole('button', { name: '取消', exact: true }).click();
      await expect(modal).toHaveCount(0);
      await page.getByTestId(`inbound-stage2-expand-${scan1.scan_id}`).click();
      await expect(
        page.getByTestId(`inbound-stage2-detail-row-${scan1.scan_id}`),
      ).toHaveCount(0);
    }
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '125-layout-metrics.json'),
      `${JSON.stringify({ source: 'inbound-stage2.spec.js T02', measurements }, null, 2)}\n`,
    );
  } finally {
    await api.dispose();
  }
});

test('T04 多托批次批量设置→保存全部→最终入账', async ({ page }) => {
  const tag = uniqueTag('f125a');
  const api = await createApi('manager');
  try {
    const fixture = await createStage2Fixture(api, { tag });
    const ticket = fixture.ticketForLine('MAT-F104-LONG-001', 6);
    const scan1 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-1',
      quantity: 3,
      marker: `${tag}-1`,
    });
    const scan2 = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-2',
      quantity: 3,
      marker: `${tag}-2`,
    });

    await gotoStage2(page);
    await page.getByTestId(`inbound-stage2-batch-${fixture.batchId}`).click();
    const row1 = page.getByTestId(`inbound-stage2-scan-${scan1.scan_id}`);
    const row2 = page.getByTestId(`inbound-stage2-scan-${scan2.scan_id}`);
    await expect(row1).toBeVisible();
    await expect(row2).toBeVisible();

    await page.getByLabel('全选', { exact: true }).check();
    await page.getByLabel('批量设置处理方式', { exact: true }).selectOption('NORMAL');
    await page.getByLabel('批量设置票货', { exact: true }).selectOption(ticket.ticket_id);
    await page.getByTestId('inbound-stage2-batch-apply').click();
    await expect(page.getByTestId('inbound-stage2-unsaved')).toContainText(
      '有 2 项修改未保存',
    );
    await expect(page.getByTestId('inbound-stage2-finalize-open')).toBeDisabled();
    await expect(row1).toContainText(ticket.ticket_no);
    await expect(row1).toContainText('未保存');
    await expect(row2).toContainText(ticket.ticket_no);

    await page.getByTestId('inbound-stage2-save-all').click();
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '已保存 2 托修改。' }),
    ).toBeVisible();
    await expect(page.getByTestId('inbound-stage2-unsaved')).toHaveCount(0);
    await expect(page.getByTestId('inbound-stage2-finalize-open')).toBeEnabled();
    const saved = await getStage2BatchByApi(api, fixture.batchId);
    for (const scan of [scan1, scan2]) {
      const row = saved.scan_pallets.find((item) => item.scan_id === scan.scan_id);
      expect(row.allocation_type).toBe('NORMAL');
      expect(row.ticket_id).toBe(ticket.ticket_id);
      expect(row.quality_status).toBe('QUALIFIED');
    }

    await page.getByTestId('inbound-stage2-finalize-open').click();
    const modal = page.getByRole('dialog');
    await expect(modal.getByTestId('inbound-stage2-preview')).toContainText(
      '扫描托盘合计 2',
    );
    await expect(modal.getByTestId('inbound-stage2-preview')).toContainText(
      '合格 2 托 / 6 件',
    );
    await modal.getByRole('button', { name: '确认入账', exact: true }).click();
    const result = page.getByTestId('inbound-stage2-result');
    await expect(result).toBeVisible();
    await expect(result).toContainText('票货 1 · 托盘 2');
    const detail = await getStage2BatchByApi(api, fixture.batchId);
    expect(detail.batch.status).toBe('FINALIZED');
    expect(detail.batch.finalization_result.tickets).toHaveLength(1);
    expect(detail.batch.finalization_result.pallets).toHaveLength(2);
  } finally {
    await api.dispose();
  }
});

test('T05 质量不合格显示为不合格异常并生成异常单', async ({ page }) => {
  const tag = uniqueTag('f125b');
  const api = await createApi('manager');
  try {
    const fixture = await createStage2Fixture(api, { tag });
    const ticket = fixture.ticketForLine('MAT-F104-LONG-002', 4);
    const scan = await uploadStage2Scan(api, {
      batchId: fixture.batchId,
      binId: fixture.binId,
      suffix: '1-1',
      quantity: 4,
      qualityStatus: 'UNQUALIFIED',
      qualityReason: '变形',
      marker: `${tag}-1`,
    });

    await gotoStage2(page);
    await page.getByTestId(`inbound-stage2-batch-${fixture.batchId}`).click();
    const row = await expandPallet(page, scan.scan_id);
    await expect(row).toContainText('不合格');
    await expect(row).toContainText('变形');
    await expect(row).toContainText('未分类');
    await chooseCandidate(
      page,
      row,
      `inbound-stage2-candidates-${scan.scan_id}`,
      ticket.ticket_no,
    );
    await expect(row).toContainText('不合格异常');
    await expect(row).not.toContainText('合格入账');
    await row.getByRole('button', { name: '保存归属与分类', exact: true }).click();
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '托盘 1-1 的归属与分类已保存。' }),
    ).toBeVisible();
    await expect(row).toContainText('不合格异常');
    await expect(row).toContainText('已保存');
    await expect(page.getByTestId('inbound-stage2-finalize-open')).toBeEnabled();

    await page.getByTestId('inbound-stage2-finalize-open').click();
    const modal = page.getByRole('dialog');
    await expect(modal.getByTestId('inbound-stage2-preview')).toContainText(
      '不合格异常（1）',
    );
    await modal.getByRole('button', { name: '确认入账', exact: true }).click();
    const result = page.getByTestId('inbound-stage2-result');
    await expect(result).toBeVisible();
    await expect(result).toContainText('异常单（1）');
    await expect(result).toContainText('不合格异常');
    const detail = await getStage2BatchByApi(api, fixture.batchId);
    expect(detail.batch.status).toBe('FINALIZED');
    const finalization = detail.batch.finalization_result;
    expect(finalization.exceptions.filter(
      (row) => row.exception_type === 'UNQUALIFIED',
    )).toHaveLength(1);
    expect(finalization.exceptions.some(
      (row) => row.exception_type === 'UNQUALIFIED'
        && row.scan_pallet_id === scan.scan_id,
    )).toBe(true);
    expect(finalization.pallets).toHaveLength(0);
    expect(finalization.receipts).toHaveLength(0);
  } finally {
    await api.dispose();
  }
});

test('T03 非主管角色直达阶段2页面被拦截且侧栏无入口', async ({ page }) => {
  await loginAs(page, 'viewer');
  await page.goto('/shipyard-inbound-batches');
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await expect(
    page.getByRole('link', { name: STAGE2_LINK, exact: true }),
  ).toHaveCount(0);
});

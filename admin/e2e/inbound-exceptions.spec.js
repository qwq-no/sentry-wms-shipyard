import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import { uniqueTag } from './inbound-helpers.js';
import {
  STAGE2_LONG_ITEM,
  STAGE2_LONG_SPEC,
} from './inbound-stage2-helpers.js';
import {
  createNoTicketException,
  createOverException,
  getExceptionByApi,
  listExceptionsByApi,
} from './inbound-exception-helpers.js';

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/111',
);
const EXCEPTIONS_LINK = '入库异常处理';

test.describe.configure({ mode: 'serial' });

async function gotoExceptions(page) {
  await loginAs(page, 'manager');
  await page.locator('nav.sidebar')
    .getByRole('link', { name: EXCEPTIONS_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound-exceptions$/);
  await expect(
    page.getByRole('heading', { name: '入库异常处理', exact: true }),
  ).toBeVisible();
}

async function collectListMetrics(page) {
  return page.evaluate(() => {
    const list = document.querySelector('.inbound-exception-list');
    const cards = [...document.querySelectorAll('.inbound-exception-card')];
    const first = cards[0]?.getBoundingClientRect();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      horizontalOverflow: document.documentElement.scrollWidth
        > document.documentElement.clientWidth + 1,
      list: list
        ? {
          clientWidth: list.clientWidth,
          scrollWidth: list.scrollWidth,
          height: Math.round(list.getBoundingClientRect().height),
        }
        : null,
      cards: cards.length,
      firstCard: first
        ? {
          width: Math.round(first.width),
          left: Math.round(first.left),
          right: Math.round(first.right),
        }
        : null,
    };
  });
}

async function collectModalMetrics(page) {
  return page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('.modal')];
    const modal = dialogs[dialogs.length - 1];
    if (!modal) return null;
    const rect = modal.getBoundingClientRect();
    const body = modal.querySelector('.modal-body');
    return {
      title: modal.querySelector('.modal-header h2')?.textContent || '',
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      bodyClientWidth: body?.clientWidth ?? null,
      bodyScrollWidth: body?.scrollWidth ?? null,
      bodyClientHeight: body?.clientHeight ?? null,
      bodyScrollHeight: body?.scrollHeight ?? null,
    };
  });
}

test('T01 异常列表、详情与退回处置完整链路，已处理记录只读', async ({ page }) => {
  const tag = uniqueTag('f111a');
  const api = await createApi('manager');
  let over;
  let noTicket;
  try {
    over = await createOverException(api, { tag });
    noTicket = await createNoTicketException(api, { tag });
  } finally {
    await api.dispose();
  }

  await gotoExceptions(page);
  const overRow = page.getByTestId(`inbound-exception-row-${over.exception.exception_id}`);
  await expect(overRow).toBeVisible({ timeout: 15000 });
  await expect(overRow).toContainText('超收');
  await expect(overRow).toContainText('后缀 1-1');
  await expect(overRow).toContainText(STAGE2_LONG_ITEM);
  await expect(overRow).toContainText(STAGE2_LONG_SPEC);
  await expect(overRow).toContainText('处理方式 —');
  await expect(overRow).toContainText('处理时间 —');

  const noTicketRow = page.getByTestId(`inbound-exception-row-${noTicket.exception.exception_id}`);
  await expect(noTicketRow).toBeVisible();
  await expect(noTicketRow).toContainText('无票异常，票货特征为空。');
  await expect(noTicketRow).toContainText('无票组');

  await overRow.click();
  const detail = page.getByRole('dialog', { name: '入库异常详情' });
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('超收');
  await expect(detail).toContainText(STAGE2_LONG_ITEM);
  await expect(detail).toContainText(STAGE2_LONG_SPEC);
  await expect(detail).toContainText('DN-F104-');
  await expect(detail.getByTestId('inbound-exception-photo')).toBeVisible();
  await expect(detail.getByTestId('inbound-exception-process-open')).toBeVisible();

  await detail.getByTestId('inbound-exception-process-open').click();
  const process = page.getByRole('dialog', { name: '处置入库异常 · 超收' });
  await expect(process).toBeVisible();
  await expect(process.getByRole('radio')).toHaveCount(3);
  await expect(process.getByRole('radio', { name: '超收入库', exact: true })).toBeVisible();
  await process.getByRole('radio', { name: '退回', exact: true }).check();
  await process.getByTestId('inbound-exception-note').fill('F111 超收部分退回供应商');
  await process.getByTestId('inbound-exception-process-submit').click();

  await expect(page.getByTestId('inbound-exceptions-notice')).toContainText(
    '入库异常已处置：退回。列表与详情已刷新。',
  );
  await expect(process).toHaveCount(0);
  await expect(detail).toContainText('异常已处理，仅可查看处置结果。');
  await expect(detail).toContainText('F111 超收部分退回供应商');
  await expect(detail.getByTestId('inbound-exception-process-open')).toHaveCount(0);

  const readApi = await createApi('manager');
  try {
    const processed = await getExceptionByApi(readApi, over.exception.exception_id);
    expect(processed.status).toBe('PROCESSED');
    expect(processed.handling_method).toBe('RETURN');
    expect(processed.note).toBe('F111 超收部分退回供应商');
    const openList = await listExceptionsByApi(readApi, '&status=OPEN');
    expect(openList.items.some((item) => item.exception_id === over.exception.exception_id))
      .toBe(false);
    const processedList = await listExceptionsByApi(readApi, '&status=PROCESSED');
    expect(processedList.items.some((item) => item.exception_id === over.exception.exception_id))
      .toBe(true);
  } finally {
    await readApi.dispose();
  }

  await detail.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(detail).toHaveCount(0);
  await expect(overRow).toHaveCount(0);

  await page.getByTestId('inbound-exceptions-status-filter').selectOption('PROCESSED');
  const processedRow = page.getByTestId(`inbound-exception-row-${over.exception.exception_id}`);
  await expect(processedRow).toBeVisible();
  await processedRow.click();
  const processedDetail = page.getByRole('dialog', { name: '入库异常详情' });
  await expect(processedDetail).toContainText('异常已处理，仅可查看处置结果。');
  await expect(processedDetail.getByTestId('inbound-exception-process-open')).toHaveCount(0);
  await processedDetail.getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByTestId('inbound-exceptions-status-filter').selectOption('OPEN');
  await noTicketRow.click();
  const noTicketDetail = page.getByRole('dialog', { name: '入库异常详情' });
  await expect(noTicketDetail).toContainText('无票异常，没有票货特征。');
  await expect(noTicketDetail).toContainText('清单—');
  await noTicketDetail.getByRole('button', { name: '关闭', exact: true }).click();
});

test('T02 长特征/长票号异常在 1440 与 1280 下的列表、详情与确认浮窗排版', async ({ page }) => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const tag = uniqueTag('f111b');
  const api = await createApi('manager');
  let over;
  try {
    over = await createOverException(api, { tag });
  } finally {
    await api.dispose();
  }

  await gotoExceptions(page);
  const row = page.getByTestId(`inbound-exception-row-${over.exception.exception_id}`);
  await expect(row).toBeVisible({ timeout: 15000 });

  const measurements = [];
  for (const size of [
    { width: 1440, height: 900, label: '1440x900' },
    { width: 1280, height: 800, label: '1280x800' },
  ]) {
    await page.setViewportSize({ width: size.width, height: size.height });
    await page.evaluate(() => window.scrollTo(0, 0));
    const listMetrics = await collectListMetrics(page);
    await expect(row).toContainText(STAGE2_LONG_ITEM);
    await expect(row).toContainText(STAGE2_LONG_SPEC);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `exception-list-${size.label}.png`),
    });

    await row.click();
    const detail = page.getByRole('dialog', { name: '入库异常详情' });
    await expect(detail).toBeVisible();
    const detailMetrics = await collectModalMetrics(page);
    await expect(detail).toContainText(STAGE2_LONG_ITEM);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `exception-detail-${size.label}.png`),
    });

    await detail.getByTestId('inbound-exception-process-open').click();
    const process = page.getByRole('dialog', { name: '处置入库异常 · 超收' });
    await expect(process).toBeVisible();
    const processMetrics = await collectModalMetrics(page);
    await expect(process.getByTestId('inbound-exception-process')).toContainText(
      '超收',
    );
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `exception-confirm-${size.label}.png`),
    });

    measurements.push({
      viewport: size.label,
      list: listMetrics,
      detail: detailMetrics,
      confirm: processMetrics,
    });

    expect(listMetrics.horizontalOverflow).toBe(false);
    expect(listMetrics.list.scrollWidth).toBeLessThanOrEqual(
      listMetrics.list.clientWidth + 1,
    );
    expect(listMetrics.cards).toBeGreaterThanOrEqual(2);
    expect(detailMetrics).not.toBeNull();
    expect(detailMetrics.left).toBeGreaterThanOrEqual(0);
    expect(detailMetrics.right).toBeLessThanOrEqual(size.width);
    expect(detailMetrics.bodyScrollWidth).toBeLessThanOrEqual(
      detailMetrics.bodyClientWidth + 1,
    );
    expect(processMetrics).not.toBeNull();
    expect(processMetrics.left).toBeGreaterThanOrEqual(0);
    expect(processMetrics.right).toBeLessThanOrEqual(size.width);
    expect(processMetrics.top).toBeGreaterThanOrEqual(0);
    expect(processMetrics.bottom).toBeLessThanOrEqual(size.height);
    expect(processMetrics.bodyScrollWidth).toBeLessThanOrEqual(
      processMetrics.bodyClientWidth + 1,
    );

    await process.getByRole('button', { name: '取消', exact: true }).click();
    await expect(process).toHaveCount(0);
    await detail.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detail).toHaveCount(0);
  }

  fs.writeFileSync(
    path.join(EVIDENCE_DIR, '111-layout-metrics.json'),
    `${JSON.stringify({ source: 'inbound-exceptions.spec.js T02', measurements }, null, 2)}\n`,
  );
});

test('T03 VIEWER 可从侧栏进入并查看列表/详情，但无任何处置入口', async ({ page }) => {
  await loginAs(page, 'viewer');
  await page.locator('nav.sidebar')
    .getByRole('link', { name: EXCEPTIONS_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound-exceptions$/);
  await expect(
    page.getByRole('heading', { name: '入库异常处理', exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId('inbound-exceptions-loading')).toHaveCount(0);

  const rows = page.locator('.inbound-exception-card');
  await expect(rows.first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('inbound-exception-process-open')).toHaveCount(0);
  await rows.first().click();
  const detail = page.getByRole('dialog', { name: '入库异常详情' });
  await expect(detail).toContainText('当前账号只读，不能处置入库异常。');
  await expect(detail.getByTestId('inbound-exception-process-open')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: /处置/ })).toHaveCount(0);
});

test('T04 RECEIVER 与 OUTBOUND 直达异常处理页被拦截', async ({ page }) => {
  await loginAs(page, 'receiver');
  await page.goto('/shipyard-inbound-exceptions');
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByText('当前账号没有可用的管理端页面，请使用小程序作业。', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: EXCEPTIONS_LINK, exact: true })).toHaveCount(0);

  await loginAs(page, 'outbound');
  await page.goto('/shipyard-inbound-exceptions');
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await expect(
    page.getByRole('heading', { name: '船厂库存看板', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: EXCEPTIONS_LINK, exact: true })).toHaveCount(0);
});

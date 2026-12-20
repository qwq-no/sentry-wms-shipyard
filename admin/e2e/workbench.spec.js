import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';

const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/116',
);
const STATE_DIR = process.env.E2E_STATE_DIR
  || path.join(ADMIN_ROOT, '.run', 'e2e-ui');

function clearCachedSession(role) {
  const cacheFile = path.join(STATE_DIR, `${role}.json`);
  if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile, { force: true });
}

async function loginFresh(page, role) {
  await page.context().clearCookies();
  clearCachedSession(role);
  await loginAs(page, role);
}

async function expectCardValue(page, testId, value) {
  await expect(page.getByTestId(testId).locator('.workbench-card-value'))
    .toHaveText(String(value));
}

test('F100 主管默认落地工作台，四个主数字/异常明细/逾期与快捷入口正确', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const summaryResponse = page.waitForResponse(
    (response) => response.url().includes('/api/shipyard/workbench/summary'),
  );

  await loginFresh(page, 'manager');
  const response = await summaryResponse;
  expect(response.status()).toBe(200);
  const body = await response.json();

  await expect(page).toHaveURL(/\/shipyard-workbench$/);
  await expect(
    page.getByRole('heading', { name: '船厂工作台', exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId('workbench-card-pending-receiving')).toBeVisible({
    timeout: 15000,
  });

  await expectCardValue(page, 'workbench-card-pending-receiving', body.pending_receiving_tickets);
  await expectCardValue(page, 'workbench-card-pending-outbound', body.pending_outbound_tickets);
  await expectCardValue(page, 'workbench-card-shortage', body.shortage_tickets);
  await expectCardValue(page, 'workbench-card-open-exceptions', body.open_exception_total);

  if (body.overdue_receiving_tickets > 0) {
    await expect(page.getByTestId('workbench-overdue')).toContainText(
      String(body.overdue_receiving_tickets),
    );
  } else {
    await expect(page.getByTestId('workbench-overdue')).toHaveCount(0);
  }

  await page.getByRole('button', { name: '展开明细', exact: true }).click();
  const detail = page.getByTestId('workbench-exception-detail');
  await expect(detail.locator('.workbench-exception-row')).toHaveCount(2);
  await expect(detail.locator('.workbench-exception-row').nth(0))
    .toContainText('入库异常');
  await expect(detail.locator('.workbench-exception-row').nth(0))
    .toContainText(String(body.open_inbound_exceptions));
  await expect(detail.locator('.workbench-exception-row').nth(1))
    .toContainText('撤销中');
  await expect(detail.locator('.workbench-exception-row').nth(1))
    .toContainText(String(body.active_reversals));
  await page.getByRole('button', { name: '收起明细', exact: true }).click();
  await expect(detail).toHaveCount(0);

  const shortcuts = page.getByTestId('workbench-shortcuts');
  for (const [label, href] of [
    ['入库清单', '/shipyard-inbound'],
    ['入库分配确认', '/shipyard-inbound-batches'],
    ['入库异常处理', '/shipyard-inbound-exceptions'],
    ['出库', '/shipyard-outbound'],
    ['库存', '/shipyard-inventory'],
    ['报表', '/shipyard-reports'],
  ]) {
    await expect(shortcuts.getByRole('link', { name: label, exact: true }))
      .toHaveAttribute('href', href);
  }
  await expect(page.getByRole('link', { name: '工作台', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('F100 工作台接口失败显示错误与重试，点击重试后恢复', async ({ page }) => {
  let summaryCalls = 0;
  const payload = {
    warehouse_id: 1,
    generated_at: '2026-12-18T10:00:00',
    pending_receiving_tickets: 7,
    pending_outbound_tickets: 3,
    shortage_tickets: 1,
    open_inbound_exceptions: 2,
    active_reversals: 0,
    open_exception_total: 2,
    overdue_receiving_tickets: 0,
  };
  await page.route(/\/api\/shipyard\/workbench\/summary/, async (route) => {
    summaryCalls += 1;
    if (summaryCalls === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'internal_error' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(payload),
    });
  });

  await loginFresh(page, 'manager');
  await expect(page).toHaveURL(/\/shipyard-workbench$/);
  const alert = page.getByRole('alert');
  await expect(alert).toBeVisible({ timeout: 15000 });
  await expect(alert).toContainText('工作台加载失败');
  const retry = alert.getByRole('button', { name: '重试', exact: true });
  await retry.click();

  await expectCardValue(page, 'workbench-card-pending-receiving', 7);
  await expectCardValue(page, 'workbench-card-pending-outbound', 3);
  await expectCardValue(page, 'workbench-card-shortage', 1);
  await expectCardValue(page, 'workbench-card-open-exceptions', 2);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(summaryCalls).toBe(2);
});

test('F100 非主管角色无工作台入口，直接访问被现有守卫拦截', async ({ page }) => {
  for (const role of ['outbound', 'viewer']) {
    await loginFresh(page, role);
    await expect(
      page.getByRole('link', { name: '工作台', exact: true }),
    ).toHaveCount(0);
    await page.goto('/shipyard-workbench');
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();
  }

  await loginFresh(page, 'receiver');
  await expect(
    page.getByRole('link', { name: '工作台', exact: true }),
  ).toHaveCount(0);
  await page.goto('/shipyard-workbench');
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByText('当前账号没有可用的管理端页面，请使用小程序作业。', { exact: true }),
  ).toBeVisible();
});

test('F100 工作台排版：1440×900 与 1280×800 无横向滚动且层级对齐', async ({ page }) => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  await loginFresh(page, 'manager');
  await expect(page.getByTestId('workbench-card-pending-receiving')).toBeVisible({
    timeout: 15000,
  });
  await page.getByRole('button', { name: '展开明细', exact: true }).click();
  await expect(page.getByTestId('workbench-exception-detail')).toBeVisible();

  const metrics = {};
  for (const viewport of [
    { width: 1440, height: 900, name: '1440x900' },
    { width: 1280, height: 800, name: '1280x800' },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await expect(page.getByTestId('workbench-card-pending-receiving')).toBeVisible();
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `workbench-${viewport.name}.png`),
    });
    metrics[viewport.name] = await page.evaluate(() => {
      const bounds = (node) => {
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        return {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          right: Math.round(rect.right),
          bottom: Math.round(rect.bottom),
        };
      };
      const cardsEl = document.querySelector('.workbench-cards');
      const cards = [...document.querySelectorAll('[data-testid^="workbench-card-"]')]
        .map((node) => ({
          testId: node.dataset.testid,
          ...bounds(node),
        }));
      const links = [...document.querySelectorAll('.workbench-quick-link')]
        .map((node) => ({
          text: (node.textContent || '').trim(),
          ...bounds(node),
        }));
      const content = document.querySelector('.content');
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        document: {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        },
        content: {
          scrollWidth: content.scrollWidth,
          clientWidth: content.clientWidth,
        },
        grid: {
          ...bounds(cardsEl),
          columns: window.getComputedStyle(cardsEl).gridTemplateColumns,
        },
        cards,
        exceptionDetail: bounds(
          document.querySelector('[data-testid="workbench-exception-detail"]'),
        ),
        shortcuts: links,
      };
    });

    const current = metrics[viewport.name];
    expect(current.viewport).toEqual({ width: viewport.width, height: viewport.height });
    expect(current.document.scrollWidth).toBeLessThanOrEqual(current.document.clientWidth);
    expect(current.content.scrollWidth).toBeLessThanOrEqual(current.content.clientWidth);
    expect(current.cards).toHaveLength(4);
    for (const card of current.cards) {
      expect(card.x).toBeGreaterThanOrEqual(0);
      expect(card.right).toBeLessThanOrEqual(viewport.width);
      expect(card.width).toBeGreaterThanOrEqual(150);
    }
    expect(current.cards[0].y).toBe(current.cards[3].y);
    expect(current.exceptionDetail).not.toBeNull();
    expect(current.exceptionDetail.right).toBeLessThanOrEqual(viewport.width);
    expect(current.shortcuts).toHaveLength(6);
    for (const link of current.shortcuts) {
      expect(link.right).toBeLessThanOrEqual(viewport.width);
    }
  }

  fs.writeFileSync(
    path.join(EVIDENCE_DIR, '116-workbench-layout-metrics.json'),
    `${JSON.stringify(metrics, null, 2)}\n`,
  );
});

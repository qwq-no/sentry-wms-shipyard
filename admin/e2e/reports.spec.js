import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';

// B85: the reports page must call the shipyard report APIs and expose the six
// report categories as tabs. This test is read-only, like the role matrix.
const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NETWORK_OUT = process.env.B85_NETWORK_OUT
  || path.join(ADMIN_ROOT, '.run', 'b85-report-network.json');

const REPORT_TABS = [
  { label: '今日收货', section: 'report-section-receiving' },
  { label: '未到货', section: 'report-section-undelivered' },
  { label: '今日出库', section: 'report-section-outbound' },
  { label: '按船号库存', section: 'report-section-by-ship' },
  { label: '未关闭差异单', section: 'report-section-aging' },
  { label: '盘点与质量', section: 'report-section-count-quality' },
];

const REPORT_NAMES = [
  'receiving',
  'undelivered',
  'outbound',
  'by-ship',
  'exception-aging',
  'count-accuracy',
  'quality',
];

test('船厂报表依次切换六个 tab，全部请求走 /api/shipyard/reports/ 且无报错', async ({ page }) => {
  const reportResponses = [];
  const legacyResponses = [];

  page.on('response', (response) => {
    const url = response.url();
    if (url.includes('/api/shipyard/reports/')) {
      reportResponses.push({ url, status: response.status() });
    } else if (url.includes('/api/reports/')) {
      legacyResponses.push({ url, status: response.status() });
    }
  });

  await loginAs(page, 'manager');
  await page.getByRole('link', { name: '船厂报表', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-reports$/);

  for (const { label, section } of REPORT_TABS) {
    const tab = page.getByRole('button', { name: label, exact: true });
    await expect(tab).toBeVisible();
    await tab.click();
    await expect(tab).toHaveClass(/active/);
    await expect(page.getByTestId(section)).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByText('报表加载失败')).toHaveCount(0);
  }

  await expect.poll(() => reportResponses.length, { timeout: 15_000 }).toBe(7);
  const names = reportResponses
    .map(({ url }) => new URL(url).pathname.split('/').pop())
    .sort();
  expect(names).toEqual([...REPORT_NAMES].sort());
  expect(reportResponses.every(({ status }) => status === 200)).toBe(true);
  expect(legacyResponses).toEqual([]);

  fs.mkdirSync(path.dirname(NETWORK_OUT), { recursive: true });
  fs.writeFileSync(
    NETWORK_OUT,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        requests: reportResponses,
        legacyRequests: legacyResponses,
      },
      null,
      2,
    ),
  );
});

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function rowsOf(payload) {
  if (!payload) return [];
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.rows)) return payload.rows;
  if (Array.isArray(payload.lines)) return payload.lines;
  return [];
}

async function getReport(api, pathName) {
  const response = await api.rawGet(pathName);
  expect(response.status, `GET /api${pathName}`).toBe(200);
  return response.body;
}

async function expectNumberCard(section, label, value) {
  const card = section.getByText(label, { exact: true }).locator('xpath=..');
  await expect(card.locator('div').nth(1)).toHaveText(displayValue(value));
}

test('R02 报表单 tab 请求失败被隔离，点击重试后仅该 tab 恢复', async ({ page }) => {
  const receivingRequests = [];
  let failFirst = true;
  await page.route('**/api/shipyard/reports/receiving*', async (route) => {
    receivingRequests.push(route.request().url());
    if (failFirst) {
      failFirst = false;
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'internal_error' }),
      });
      return;
    }
    await route.continue();
  });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await loginAs(page, 'manager');
  await page.getByRole('link', { name: '船厂报表', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-reports$/);

  const receiving = page.getByTestId('report-section-receiving');
  const alert = receiving.getByRole('alert');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('报表加载失败');

  await page.getByRole('button', { name: '未到货', exact: true }).click();
  const undelivered = page.getByTestId('report-section-undelivered');
  await expect(undelivered.locator('.data-table-wrapper')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  await page.getByRole('button', { name: '今日收货', exact: true }).click();
  await expect(alert).toBeVisible();
  await alert.getByRole('button', { name: '重试', exact: true }).click();
  await expect(receiving.getByRole('alert')).toHaveCount(0);
  await expect(
    receiving.getByText('待收货票数', { exact: true }),
  ).toBeVisible();
  expect(receivingRequests.length).toBe(2);
  expect(pageErrors).toEqual([]);
});

for (const role of ['outbound', 'viewer']) {
  test(`R03 ${role.toUpperCase()} 侧栏不显示船厂报表入口`, async ({ page }) => {
    await loginAs(page, role);
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: '船厂报表', exact: true }),
    ).toHaveCount(0);
  });

  test(`R03 ${role.toUpperCase()} 直接访问报表 URL 应重定向且报表 API 应返回 403`, async ({ page }) => {
    test.fail(
      true,
      `B89 缺陷：${role.toUpperCase()} 直接访问 /shipyard-reports 未重定向，且 7 个报表 API 依赖 inventory 页面键返回 200（期望 403）`,
    );
    test.info().annotations.push({
      type: 'defect',
      description: 'B89 R03: reports endpoints only require the inventory page key, which OUTBOUND/VIEWER hold',
    });

    await loginAs(page, role);
    await page.goto('/shipyard-reports');
    await expect.soft(page).toHaveURL(/\/shipyard-inventory$/);
    await expect.soft(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible({ timeout: 3000 });

    const api = await createApi(role);
    try {
      for (const name of REPORT_NAMES) {
        const response = await api.rawGet(
          `/shipyard/reports/${name}?warehouse_id=1`,
        );
        expect.soft(
          response.status,
          `${role.toUpperCase()} GET /api/shipyard/reports/${name}`,
        ).toBe(403);
      }
    } finally {
      await api.dispose();
    }
  });
}

test('R04 报表刷新与重新进入后数字与接口一致，空态与加载更多与接口一致', async ({ page }) => {
  const api = await createApi('manager');
  try {
    await loginAs(page, 'manager');
    await page.getByRole('link', { name: '船厂报表', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-reports$/);

    const receivingSection = page.getByTestId('report-section-receiving');
    const outboundSection = page.getByTestId('report-section-outbound');
    const countSection = page.getByTestId('report-count-accuracy');

    async function expectReceivingMatches() {
      const payload = await getReport(
        api,
        '/shipyard/reports/receiving?warehouse_id=1',
      );
      const cards = [
        ['待收货票数', payload.pending_ticket_count],
        ['今日已收票数', payload.received_ticket_count_today],
        ['缺件票数', payload.shortage_ticket_count],
        ['部分补货票数', payload.partial_replenishment_ticket_count],
        ['未关闭差异单', payload.open_exception_count],
      ];
      for (const [label, value] of cards) {
        await expectNumberCard(receivingSection, label, value);
      }
    }

    async function expectOutboundMatches() {
      const payload = await getReport(
        api,
        '/shipyard/reports/outbound?warehouse_id=1',
      );
      const cards = [
        ['待出库任务', payload.pending_task_count],
        ['进行中单', payload.in_progress_order_count],
        ['部分出库单', payload.partial_order_count],
        ['已出库单', payload.outbound_order_count],
        ['已装车单', payload.loaded_order_count],
        ['缺货行', payload.shortage_line_count],
      ];
      for (const [label, value] of cards) {
        await expectNumberCard(outboundSection, label, value);
      }
    }

    async function expectCountMatches() {
      const payload = await getReport(
        api,
        '/shipyard/reports/count-accuracy?warehouse_id=1&days=30',
      );
      const cards = [
        ['盘点单数', payload.session_count],
        ['差异行数', payload.variance_line_count],
        ['差异数量合计', payload.variance_quantity_total],
        ['调整流水条数', payload.adjustment_ledger_count],
      ];
      for (const [label, value] of cards) {
        await expectNumberCard(countSection, label, value);
      }
    }

    await expect(
      receivingSection.getByText('待收货票数', { exact: true }),
    ).toBeVisible();
    await expectReceivingMatches();

    await page.getByRole('button', { name: '今日出库', exact: true }).click();
    await expect(
      outboundSection.getByText('待出库任务', { exact: true }),
    ).toBeVisible();
    await expectOutboundMatches();

    await page.getByRole('button', { name: '盘点与质量', exact: true }).click();
    await expect(
      countSection.getByText('盘点单数', { exact: true }),
    ).toBeVisible();
    await expectCountMatches();

    await page.reload();
    await expect(
      receivingSection.getByText('待收货票数', { exact: true }),
    ).toBeVisible();
    await expectReceivingMatches();

    await page.getByRole('link', { name: '船厂库存看板', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await page.getByRole('link', { name: '船厂报表', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-reports$/);
    await expect(
      receivingSection.getByText('待收货票数', { exact: true }),
    ).toBeVisible();
    await expectReceivingMatches();
    await page.getByRole('button', { name: '今日出库', exact: true }).click();
    await expect(
      outboundSection.getByText('待出库任务', { exact: true }),
    ).toBeVisible();
    await expectOutboundMatches();

    const undeliveredPayload = await getReport(
      api,
      '/shipyard/reports/undelivered?warehouse_id=1&limit=50&offset=0',
    );
    const undeliveredItems = rowsOf(undeliveredPayload);
    await page.getByRole('button', { name: '未到货', exact: true }).click();
    const undeliveredSection = page.getByTestId('report-section-undelivered');
    await expect(
      undeliveredSection.locator('.data-table-wrapper'),
    ).toBeVisible();
    if (undeliveredItems.length === 0) {
      await expect(
        undeliveredSection.getByText('暂无未到货清单', { exact: true }),
      ).toBeVisible();
      await expect(
        undeliveredSection.getByRole('button', { name: /加载更多/ }),
      ).toHaveCount(0);
    } else {
      await expect(
        undeliveredSection.locator('tbody tr'),
      ).toHaveCount(undeliveredItems.length);
      const hasTotal = Number.isFinite(Number(undeliveredPayload.total));
      const canLoadMore = hasTotal
        ? undeliveredItems.length < Number(undeliveredPayload.total)
        : undeliveredItems.length >= 50;
      const loadMore = undeliveredSection.getByRole('button', {
        name: `加载更多（已显示 ${undeliveredItems.length} 行）`,
        exact: true,
      });
      if (canLoadMore) {
        await expect(loadMore).toBeVisible();
        const responsePromise = page.waitForResponse((response) => (
          response.url().includes('/api/shipyard/reports/undelivered')
          && new URL(response.url()).searchParams.get('limit') === '100'
        ));
        await loadMore.click();
        await responsePromise;
        const morePayload = await getReport(
          api,
          '/shipyard/reports/undelivered?warehouse_id=1&limit=100&offset=0',
        );
        await expect(
          undeliveredSection.locator('tbody tr'),
        ).toHaveCount(rowsOf(morePayload).length);
        await expect(undeliveredSection.getByRole('alert')).toHaveCount(0);
      } else {
        await expect(loadMore).toHaveCount(0);
      }
    }

    const agingPayload = await getReport(
      api,
      '/shipyard/reports/exception-aging?warehouse_id=1',
    );
    const agingItems = rowsOf(agingPayload);
    await page.getByRole('button', { name: '未关闭差异单', exact: true })
      .click();
    const agingSection = page.getByTestId('report-section-aging');
    await expect(agingSection.locator('.data-table-wrapper')).toBeVisible();
    if (agingItems.length === 0) {
      await expect(
        agingSection.getByText('暂无未关闭差异单', { exact: true }),
      ).toBeVisible();
    } else {
      await expect(agingSection.locator('tbody tr'))
        .toHaveCount(agingItems.length);
    }

    const byShipPayload = await getReport(
      api,
      '/shipyard/reports/by-ship?warehouse_id=1',
    );
    const ships = Array.isArray(byShipPayload.ships)
      ? byShipPayload.ships
      : [];
    await page.getByRole('button', { name: '按船号库存', exact: true }).click();
    const byShipSection = page.getByTestId('report-section-by-ship');
    await expect(byShipSection.locator('.data-table-wrapper')).toBeVisible();
    if (ships.length === 0) {
      await expect(
        byShipSection.getByText('暂无在库票货', { exact: true }),
      ).toBeVisible();
    } else {
      await expect(byShipSection.locator('tbody tr')).toHaveCount(ships.length);
    }

    const qualityPayload = await getReport(
      api,
      '/shipyard/reports/quality?warehouse_id=1',
    );
    const manufacturers = Array.isArray(qualityPayload.manufacturers)
      ? qualityPayload.manufacturers
      : rowsOf(qualityPayload);
    await page.getByRole('button', { name: '盘点与质量', exact: true }).click();
    const qualitySection = page.getByTestId('report-quality');
    await expect(qualitySection.locator('.data-table-wrapper')).toBeVisible();
    if (manufacturers.length === 0) {
      await expect(
        qualitySection.getByText('暂无厂家质量数据', { exact: true }),
      ).toBeVisible();
    } else {
      await expect(qualitySection.locator('tbody tr'))
        .toHaveCount(manufacturers.length);
    }

    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';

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

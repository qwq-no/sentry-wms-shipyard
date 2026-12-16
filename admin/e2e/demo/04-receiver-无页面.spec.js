import { test, expect } from '@playwright/test';
import {
  beat,
  capture,
  loginUi,
  saveVideo,
} from './demo-helpers.js';

test.afterEach(async ({ page }, testInfo) => {
  await saveVideo(page, testInfo);
});

test('04-receiver-无页面', async ({ page }) => {
  const noPagesZh = '当前账号没有可用的管理端页面，请使用小程序作业。';
  const noPagesEn = 'This account has no available admin pages. Please use the mini program to work.';

  await loginUi(page, 'receiver');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText(noPagesZh, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '船厂库存看板', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '用户', exact: true })).toHaveCount(0);
  await beat(page, 700);
  await capture(page, 'b89-demo-04-receiver-zh.png');

  await page.getByRole('button', { name: '语言', exact: true }).click();
  await beat(page, 250);
  await page.getByRole('menuitem', { name: 'English', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByText(noPagesEn, { exact: true })).toBeVisible();
  await beat(page, 700);
  await capture(page, 'b89-demo-04-receiver-en.png');

  await page.getByRole('button', { name: 'Language', exact: true }).click();
  await page.getByRole('menuitem', { name: '中文', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');

  await page.goto('/items');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText(noPagesZh, { exact: true })).toBeVisible();
  await beat(page, 600);
  await capture(page, 'b89-demo-04-receiver-redirect.png');
});

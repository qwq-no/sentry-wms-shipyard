import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { defineConfig, devices } from '@playwright/test';

// F234 short demo recording config. Ordinary regression and the F228 demo
// config are untouched: this testMatch only picks the 234 demo spec.
const here = path.dirname(fileURLToPath(import.meta.url));
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';

export default defineConfig({
  testDir: here,
  testMatch: 'prewarehouse-demo-recording-234.demo.js',
  timeout: 600_000,
  expect: { timeout: 20_000 },
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  outputDir: path.resolve(here, '../../.run/playwright-demo-234/playwright-results'),
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    viewport: { width: 1600, height: 900 },
    trace: 'off',
    screenshot: 'only-on-failure',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  },
  projects: [
    {
      name: 'chromium',
    },
  ],
});

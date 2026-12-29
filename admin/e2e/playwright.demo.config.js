import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { defineConfig, devices } from '@playwright/test';

// F228 demo-only recording config. The ordinary playwright.config.js stays
// untouched and its default testMatch (*.spec.js) never picks up the
// *.demo.js recording spec, so normal regression remains fast.
const here = path.dirname(fileURLToPath(import.meta.url));
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';

export default defineConfig({
  testDir: here,
  testMatch: 'prewarehouse-demo-recording.demo.js',
  timeout: 900_000,
  expect: { timeout: 20_000 },
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  outputDir: path.resolve(here, '../../.run/playwright-demo-228/playwright-results'),
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    viewport: { width: 1600, height: 900 },
    video: { mode: 'on', size: { width: 1600, height: 900 } },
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

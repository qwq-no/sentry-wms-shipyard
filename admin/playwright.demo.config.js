import process from 'node:process';
import { defineConfig, devices } from '@playwright/test';

// B89: the demo config selects only the recorded walkthrough specs under
// e2e/demo. The default Playwright config ignores that directory, so the
// regular regression run stays video-free. Recordings are written to
// .run/demo-videos/ (gitignored) by the specs' afterEach hook.
const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';

export default defineConfig({
  testDir: './e2e/demo',
  timeout: 240_000,
  expect: { timeout: 15_000 },
  retries: 0,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  outputDir: '.run/playwright-demo-results',
  use: {
    baseURL,
    trace: 'off',
    screenshot: 'only-on-failure',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: { width: 1440, height: 900 },
    video: { mode: 'on', size: { width: 1440, height: 900 } },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});

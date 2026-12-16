import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { ACCOUNTS, DEFAULT_PASSWORD } from '../fixtures.js';

// B89: shared helpers for the four recorded demo walkthroughs. Setup data is
// created through the public HTTP API before the recording starts; the demo
// itself only uses real UI actions/assertions (no setData shortcuts).
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ADMIN_ROOT = path.resolve(HERE, '..', '..');
export const REPO_ROOT = path.resolve(ADMIN_ROOT, '..');
export const VIDEO_DIR = process.env.B89_VIDEO_DIR
  || path.join(ADMIN_ROOT, '.run', 'demo-videos');
export const EVIDENCE_DIR = process.env.B89_EVIDENCE_OUT
  || path.join(REPO_ROOT, 'docs', 'evidence', '89');

export function loginCard(page) {
  return page.locator('.login-card');
}

/** Log in through the real login form so every video visibly starts there. */
export async function loginUi(page, role) {
  const username = ACCOUNTS[role] || role;
  const password = process.env.E2E_PASSWORD || DEFAULT_PASSWORD;
  await page.context().clearCookies();
  await page.goto('/login');
  const card = loginCard(page);
  await card.locator('input[type="text"]').fill(username);
  await card.locator('input[type="password"]').fill(password);
  const responsePromise = page.waitForResponse(
    (response) => response.url().includes('/api/auth/login')
      && response.request().method() === 'POST',
  );
  await card.getByRole('button', { name: '登录', exact: true }).click();
  await responsePromise;
  try {
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15_000 });
  } catch {
    const loginError = await page.locator('.login-error').textContent().catch(() => null);
    throw new Error(
      `演示登录失败：${role}${loginError ? `（${loginError.trim()}）` : ''}`,
    );
  }
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 15_000 });
}

/** Small human-readable pause; only used by the recorded demo specs. */
export async function beat(page, ms = 450) {
  await page.waitForTimeout(ms);
}

export function sectionByHeading(page, name) {
  return page
    .getByRole('heading', { name, exact: true })
    .locator('xpath=ancestor::section[1]');
}

export function modalByHeading(page, name) {
  return page.locator('.modal').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
}

export async function capture(page, name) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const target = path.join(EVIDENCE_DIR, name);
  await page.screenshot({ path: target, fullPage: false });
  return target;
}

function videoName(title) {
  return `${title.replace(/[<>:"/\\|?*]+/g, '-')}.webm`;
}

/** Save the context video under .run/demo-videos (never committed). */
export async function saveVideo(page, testInfo) {
  const video = page.video();
  if (!video) return;
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  const target = path.join(VIDEO_DIR, videoName(testInfo.title));
  // Playwright finalizes the webm when the browser context closes; close it
  // explicitly here so saveAs does not wait for the harness teardown.
  await page.context().close().catch(() => {});
  await video.saveAs(target);
  const stat = fs.statSync(target);
  const metricsPath = path.join(VIDEO_DIR, 'b89-demo-videos.json');
  let metrics = {};
  try {
    metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
  } catch {
    metrics = {};
  }
  metrics[testInfo.title] = {
    file: path.basename(target),
    bytes: stat.size,
    recordedAt: new Date().toISOString(),
  };
  fs.writeFileSync(metricsPath, JSON.stringify(metrics, null, 2));
}

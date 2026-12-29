import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { request } from '@playwright/test';
import { ACCOUNTS, DEFAULT_PASSWORD } from './fixtures.js';
import { REPO_ROOT, WAREHOUSE_ID } from './prewarehouse-full-chain.helpers.js';

// F228 demo-recording helpers. Ordinary E2E specs never import this file.
// Pacing can be shortened only for local debugging with F228_DEBUG_FAST=1;
// the recording runner refuses to publish evidence when that flag is set.

export const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';
export const DEMO_RUN_DIR = path.join(REPO_ROOT, '.run/e2e-full-chain/228');
export const DEMO_BATCH_FILE = path.join(DEMO_RUN_DIR, 'batch.json');
export const DEMO_META_DIR = path.join(DEMO_RUN_DIR, 'meta');
export const DEMO_VIDEO_DIR = path.join(REPO_ROOT, '.run/playwright-demo-228/videos');
export const DEMO_SCREENSHOT_DIR = path.join(REPO_ROOT, '.run/playwright-demo-228/screenshots');
export const DEMO_RAW_VIDEO_DIR = path.join(REPO_ROOT, '.run/playwright-demo-228/raw');

export const FAST = process.env.F228_DEBUG_FAST === '1';
export const PACE_SCALE = FAST ? 0.03 : 1;

export const BEAT = Object.freeze({
  before: 950,
  after: 1200,
  load: 1900,
  result: 4200,
  card: 2900,
  switch: 2600,
});

function scaled(ms) {
  return FAST ? Math.max(40, Math.round(ms * PACE_SCALE)) : ms;
}

export async function pause(page, ms = 1000) {
  await page.waitForTimeout(scaled(ms));
}

export function readDemoBatch() {
  return JSON.parse(fs.readFileSync(DEMO_BATCH_FILE, 'utf8'));
}

export function writeDemoBatch(batch) {
  fs.mkdirSync(path.dirname(DEMO_BATCH_FILE), { recursive: true });
  fs.writeFileSync(DEMO_BATCH_FILE, `${JSON.stringify(batch, null, 2)}\n`);
}

export function ensureDemoRunDirs() {
  for (const dir of [DEMO_RUN_DIR, DEMO_META_DIR, DEMO_VIDEO_DIR, DEMO_SCREENSHOT_DIR, DEMO_RAW_VIDEO_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export async function ensureDemoStyle(page) {
  await page.evaluate(() => {
    if (document.getElementById('f228-demo-style')) return;
    const style = document.createElement('style');
    style.id = 'f228-demo-style';
    style.textContent = `
      .f228-spot {
        position: fixed; z-index: 2147483000; pointer-events: none;
        border: 3px solid #f59e0b; border-radius: 8px;
        box-shadow: 0 0 0 4px rgba(245,158,11,.20), 0 0 26px rgba(245,158,11,.70);
        transition: opacity .35s ease;
      }
      .f228-card {
        position: fixed; inset: 0; z-index: 2147483001; pointer-events: none;
        display: flex; align-items: center; justify-content: center;
        background: linear-gradient(135deg, #0f172a 0%, #1e293b 55%, #0b3b4a 100%);
        color: #f8fafc; font-family: "Segoe UI", "Microsoft YaHei", sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      .f228-card-caption {
        inset: auto 0 34px 0; background: transparent; align-items: flex-end;
      }
      .f228-card-inner {
        max-width: 1220px; margin: 0 52px; padding: 38px 50px;
        border-radius: 20px; background: rgba(15,23,42,.95);
        border: 1px solid rgba(148,163,184,.35);
        box-shadow: 0 26px 70px rgba(0,0,0,.5);
      }
      .f228-eyebrow {
        font-size: 21px; letter-spacing: .24em; color: #5eead4;
        margin-bottom: 16px; font-weight: 600;
      }
      .f228-title { font-size: 58px; font-weight: 700; line-height: 1.25; margin: 0 0 20px; }
      .f228-lines p { font-size: 25px; line-height: 1.62; color: #cbd5e1; margin: 0 0 8px; }
      .f228-card-caption .f228-card-inner { padding: 26px 36px; }
      .f228-card-caption .f228-eyebrow { font-size: 17px; margin-bottom: 8px; }
      .f228-card-caption .f228-title { font-size: 34px; margin-bottom: 8px; }
      .f228-card-caption .f228-lines p { font-size: 22px; margin: 0; }
    `;
    document.head.appendChild(style);
  }).catch(() => {});
}

export async function spotlight(page, locator) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 3000 });
  } catch {
    // Element may already be visible or disappear on refresh; best effort.
  }
  const box = await locator.boundingBox().catch(() => null);
  if (!box) return;
  await ensureDemoStyle(page);
  await page.evaluate(({ x, y, width, height }) => {
    document.querySelectorAll('.f228-spot').forEach((node) => node.remove());
    const ring = document.createElement('div');
    ring.className = 'f228-spot';
    ring.style.left = `${Math.max(2, x - 5)}px`;
    ring.style.top = `${Math.max(2, y - 5)}px`;
    ring.style.width = `${width + 10}px`;
    ring.style.height = `${height + 10}px`;
    document.body.appendChild(ring);
    window.setTimeout(() => ring.remove(), 2800);
  }, { x: box.x, y: box.y, width: box.width, height: box.height });
}

export async function demoClick(page, locator, { before = BEAT.before, after = BEAT.after } = {}) {
  await locator.waitFor({ state: 'visible', timeout: 30_000 });
  await spotlight(page, locator);
  await pause(page, before);
  await locator.click();
  await pause(page, after);
}

export async function demoFill(
  page,
  locator,
  text,
  { before = BEAT.before, after = BEAT.after, charDelay = 55 } = {},
) {
  await locator.waitFor({ state: 'visible', timeout: 30_000 });
  await spotlight(page, locator);
  await pause(page, before);
  await locator.click();
  await locator.press('Control+A');
  await locator.press('Backspace');
  if (text) {
    await locator.pressSequentially(String(text), {
      delay: FAST ? 1 : charDelay,
    });
  }
  await pause(page, after);
}

export async function demoSelect(page, locator, option, { before = 850, after = 1050 } = {}) {
  await locator.waitFor({ state: 'visible', timeout: 30_000 });
  await spotlight(page, locator);
  await pause(page, before);
  await locator.selectOption(option);
  await pause(page, after);
}

export async function showCard(page, {
  eyebrow = '',
  title = '',
  lines = [],
  hold = BEAT.card,
  variant = 'cover',
} = {}) {
  await ensureDemoStyle(page);
  await page.evaluate(({ eyebrowText, titleText, lineTexts, cardVariant }) => {
    document.querySelectorAll('.f228-card').forEach((node) => node.remove());
    const card = document.createElement('div');
    card.className = `f228-card f228-card-${cardVariant}`;
    const inner = document.createElement('div');
    inner.className = 'f228-card-inner';
    if (eyebrowText) {
      const eyebrow = document.createElement('div');
      eyebrow.className = 'f228-eyebrow';
      eyebrow.textContent = eyebrowText;
      inner.appendChild(eyebrow);
    }
    if (titleText) {
      const title = document.createElement('div');
      title.className = 'f228-title';
      title.textContent = titleText;
      inner.appendChild(title);
    }
    if (lineTexts.length > 0) {
      const body = document.createElement('div');
      body.className = 'f228-lines';
      for (const text of lineTexts) {
        const p = document.createElement('p');
        p.textContent = text;
        body.appendChild(p);
      }
      inner.appendChild(body);
    }
    card.appendChild(inner);
    document.body.appendChild(card);
  }, {
    eyebrowText: eyebrow,
    titleText: title,
    lineTexts: lines,
    cardVariant: variant,
  });
  await pause(page, hold);
  await page.evaluate(() => {
    document.querySelectorAll('.f228-card').forEach((node) => node.remove());
  });
}

export async function caption(page, title, lines = [], hold = 3200) {
  await showCard(page, {
    eyebrow: '演示说明（仅录屏叠加，不属于产品界面）',
    title,
    lines,
    hold,
    variant: 'caption',
  });
}

export async function removeCards(page) {
  await page.evaluate(() => {
    document.querySelectorAll('.f228-card').forEach((node) => node.remove());
  }).catch(() => {});
}

export async function demoGoto(page, route) {
  await page.goto(route);
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 30_000 });
  await pause(page, BEAT.load);
  await ensureDemoStyle(page);
}

export async function slowScrollY(page, {
  container = null,
  steps = 8,
  delay = 380,
  fraction = 1,
  pauseAtEnd = 0,
} = {}) {
  const max = await page.evaluate((selector) => {
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) return 0;
      return Math.max(0, el.scrollHeight - el.clientHeight);
    }
    return Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  }, container);
  for (let i = 1; i <= steps; i += 1) {
    const target = Math.round(max * fraction * i / steps);
    await page.evaluate(({ selector, top }) => {
      if (selector) {
        const el = document.querySelector(selector);
        if (el) el.scrollTop = top;
      } else {
        window.scrollTo(0, top);
      }
    }, { selector: container, top: target });
    await page.waitForTimeout(scaled(delay));
  }
  if (pauseAtEnd) await pause(page, pauseAtEnd);
  return max;
}

export async function slowScrollX(page, locator, {
  steps = 8,
  delay = 380,
  direction = 1,
  pauseAtEnd = 0,
} = {}) {
  const max = await locator.evaluate((el) => Math.max(0, el.scrollWidth - el.clientWidth));
  for (let i = 1; i <= steps; i += 1) {
    const ratio = direction > 0 ? i / steps : 1 - (i / steps);
    await locator.evaluate((el, left) => { el.scrollLeft = left; }, Math.round(max * ratio));
    await page.waitForTimeout(scaled(delay));
  }
  if (pauseAtEnd) await pause(page, pauseAtEnd);
  return max;
}

export async function closeTopDialog(page) {
  const dialogs = page.getByRole('dialog');
  const count = await dialogs.count();
  if (count === 0) return;
  const dialog = dialogs.last();
  const close = dialog.locator('.modal-close');
  if (await close.count()) {
    await close.first().click();
  } else {
    await page.keyboard.press('Escape');
  }
  await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
  await pause(page, 800);
}

export async function takeScreenshot(page, name) {
  fs.mkdirSync(DEMO_SCREENSHOT_DIR, { recursive: true });
  const target = path.join(DEMO_SCREENSHOT_DIR, name);
  await page.screenshot({ path: target, fullPage: false });
  return target;
}

export async function loginState(roleOrUsername) {
  const username = ACCOUNTS[roleOrUsername] || roleOrUsername;
  const password = process.env.E2E_PASSWORD || DEFAULT_PASSWORD;
  const context = await request.newContext({ baseURL: BASE_URL });
  try {
    const response = await context.post('/api/auth/login', { data: { username, password } });
    if (!response.ok()) {
      throw new Error(`Demo API login failed for ${roleOrUsername}: HTTP ${response.status()}`);
    }
    return await context.storageState();
  } finally {
    await context.dispose();
  }
}

export async function applySession(context, state) {
  await context.clearCookies();
  if (Array.isArray(state?.cookies) && state.cookies.length > 0) {
    await context.addCookies(state.cookies);
  }
}

export async function openDemoPage(browser) {
  ensureDemoRunDirs();
  const context = await browser.newContext({
    baseURL: BASE_URL,
    viewport: { width: 1600, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    recordVideo: {
      dir: DEMO_RAW_VIDEO_DIR,
      size: { width: 1600, height: 900 },
    },
  });
  await context.addInitScript((warehouseId) => {
    try {
      window.sessionStorage.setItem('sentry_warehouse_id', String(warehouseId));
    } catch {
      // about:blank has no storage; the script runs again on the real page.
    }
  }, WAREHOUSE_ID);
  const page = await context.newPage();
  return { context, page };
}

export async function finishChapter({ context, page, number, title, file, startedAt, batch, accounts, preconditions }) {
  const video = page.video();
  await context.close();
  const target = path.join(DEMO_VIDEO_DIR, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (video) await video.saveAs(target);
  const endedAt = Date.now();
  const meta = {
    number,
    title,
    file,
    started_at: new Date(startedAt).toISOString(),
    ended_at: new Date(endedAt).toISOString(),
    duration_ms: endedAt - startedAt,
    size_bytes: fs.existsSync(target) ? fs.statSync(target).size : 0,
    tag: batch?.tag || null,
    ship_no: batch?.ship_no || null,
    accounts,
    api_preconditions: preconditions,
    debug_fast: FAST,
  };
  fs.mkdirSync(DEMO_META_DIR, { recursive: true });
  fs.writeFileSync(path.join(DEMO_META_DIR, `chapter-${number}.json`), `${JSON.stringify(meta, null, 2)}\n`);
  return meta;
}

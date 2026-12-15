import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// B71: demo accounts from api/scripts/seed_shipyard_demo_users.py. `role` can
// be one of these short keys or a raw username; both resolve to a real login.
const ACCOUNTS = {
  admin: 'demo_shipyard_admin',
  manager: 'demo_shipyard_manager',
  receiver: 'demo_shipyard_receiver',
  outbound: 'demo_shipyard_outbound',
};

const DEFAULT_PASSWORD = 'ShipyardDemo2026!';

// The task book asks for the cache under `.run/`; run.ps1 mounts the repo
// root `.run/` at `/app/.run/` inside the Playwright container, so the same
// path works on both sides.
const STATE_DIR = process.env.E2E_STATE_DIR || path.join(ADMIN_ROOT, '.run', 'e2e-ui');

function statePath(role) {
  return path.join(STATE_DIR, `${role}.json`);
}

function usernameFor(role) {
  return ACCOUNTS[role] || role;
}

/**
 * The warehouse picker is driven by sessionStorage and only lists
 * `/api/admin/warehouses`, which a SHIPYARD_MANAGER is not granted (403). The
 * manager account itself carries `warehouse_id` on `/auth/me`, so seed the
 * session value the same way a picker selection would and reload.
 */
async function ensureWarehouseSelected(page) {
  const hasWarehouse = await page.evaluate(() => Boolean(sessionStorage.getItem('sentry_warehouse_id')));
  if (hasWarehouse) return;

  const user = await page.evaluate(async () => {
    const res = await fetch('/api/auth/me', { credentials: 'include' });
    return res.ok ? res.json() : null;
  });
  const warehouseId = user && (user.warehouse_id
    || (Array.isArray(user.warehouse_ids) ? user.warehouse_ids[0] : null));
  if (!warehouseId) return;

  await page.evaluate((id) => sessionStorage.setItem('sentry_warehouse_id', String(id)), warehouseId);
  await page.reload();
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 15000 });
}

/**
 * Log in through the real login page (form submit → main shell). The session
 * cookie is then saved as Playwright storageState under `.run/e2e-ui/<role>.json`
 * so later runs can reuse it; an expired or rejected cache falls back to a
 * fresh UI login.
 */
export async function loginAs(page, role = 'manager') {
  const username = usernameFor(role);
  const password = process.env.E2E_PASSWORD || DEFAULT_PASSWORD;
  const cacheFile = statePath(role);

  if (fs.existsSync(cacheFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      await page.context().clearCookies();
      if (Array.isArray(state.cookies) && state.cookies.length > 0) {
        await page.context().addCookies(state.cookies);
      }
      for (const origin of state.origins || []) {
        if (!Array.isArray(origin.localStorage) || origin.localStorage.length === 0) continue;
        await page.addInitScript((items) => {
          for (const item of items) window.localStorage.setItem(item.name, item.value);
        }, origin.localStorage);
      }
      await page.goto('/');
      await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 5000 });
      await ensureWarehouseSelected(page);
      return;
    } catch {
      // Cached cookie expired or the shell did not appear: log in again.
    }
  }

  await page.goto('/login');
  // The login form renders <label> and <input> as siblings (no htmlFor), so
  // getByLabel cannot resolve the accessible name; target the fields by type
  // inside the login card instead.
  const loginCard = page.locator('.login-card');
  await loginCard.locator('input[type="text"]').fill(username);
  await loginCard.locator('input[type="password"]').fill(password);
  await loginCard.getByRole('button', { name: '登录', exact: true }).click();

  try {
    await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 15000 });
  } catch (error) {
    const loginError = await page.locator('.login-error').textContent().catch(() => null);
    throw new Error(
      `UI login failed for "${role}" (${username}): ${loginError ? loginError.trim() : 'still on /login'}`,
    );
  }
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 15000 });
  await ensureWarehouseSelected(page);

  fs.mkdirSync(STATE_DIR, { recursive: true });
  await page.context().storageState({ path: cacheFile });
}

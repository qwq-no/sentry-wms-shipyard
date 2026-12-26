import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { request } from '@playwright/test';

// Shared locators for the admin modals and audit filters whose <label> is a
// sibling of the control. Keeping the lookups here avoids brittle nth selectors.
export const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';

export function uniqueSuffix() {
  return `${Date.now().toString(36)}${randomUUID().slice(0, 6)}`.toLowerCase();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function modalByTitle(page, title) {
  return page.locator('.modal').filter({
    has: page.getByRole('heading', { name: title, exact: true }),
  });
}

// Modal forms and the audit filter render `<label>名称</label><input />`.
export function fieldAfterLabel(scope, labelText) {
  const label = scope.locator('label').filter({
    hasText: new RegExp(`^${escapeRegExp(labelText)}$`),
  }).first();
  return label.locator(
    'xpath=following-sibling::*[self::input or self::select or self::textarea][1]',
  );
}

export function tableRow(scope, text) {
  return scope.locator('tbody tr').filter({ hasText: text }).first();
}

// Verify a freshly created user's password through the real HTTP login flow
// and read /auth/me (which carries allowed_pages). Uses its own request
// context so the browser session under test is untouched.
export async function loginWithPassword(username, password) {
  const context = await request.newContext({ baseURL: BASE_URL });
  try {
    const loginResponse = await context.post('/api/auth/login', {
      data: { username, password },
    });
    if (!loginResponse.ok()) {
      return {
        ok: false,
        status: loginResponse.status(),
        me: null,
        allowedPages: [],
      };
    }
    const meResponse = await context.get('/api/auth/me');
    const me = meResponse.ok() ? await meResponse.json() : null;
    return {
      ok: true,
      status: loginResponse.status(),
      me,
      allowedPages: me?.allowed_pages || [],
    };
  } finally {
    await context.dispose();
  }
}

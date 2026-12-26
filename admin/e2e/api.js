import { request } from '@playwright/test';
import process from 'node:process';
import { ACCOUNTS, DEFAULT_PASSWORD } from './fixtures.js';

// F161: slim HTTP-only fixture helpers for the retained admin specs.
// Nothing here touches the database; all writes go through the same public
// API the UI uses. run.ps1 restores the dev database after the run.
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';
const DEFAULT_ROLE = 'manager';
const PASSWORD = process.env.E2E_PASSWORD || DEFAULT_PASSWORD;

function usernameFor(roleOrUsername) {
  if (roleOrUsername === DEFAULT_ROLE && process.env.E2E_USERNAME) {
    return process.env.E2E_USERNAME;
  }
  return ACCOUNTS[roleOrUsername] || roleOrUsername;
}

async function bodyOf(response, label) {
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok()) {
    throw new Error(`${label}: HTTP ${response.status()} ${text.slice(0, 400)}`);
  }
  return data;
}

async function loginContext(context, username, password) {
  const loginResponse = await context.post('/api/auth/login', {
    data: { username, password },
  });
  await bodyOf(loginResponse, 'API 登录');
  const state = await context.storageState();
  const csrf = (state.cookies || []).find(
    (cookie) => cookie.name === 'sentry_csrf',
  )?.value;
  if (!csrf) throw new Error('API 登录后没有拿到 sentry_csrf');
  return { 'X-CSRF-Token': csrf };
}

/**
 * Create an authenticated API context using the same cookie + CSRF flow as
 * the admin SPA. The returned object is disposed with `dispose()`.
 */
export async function createApi(roleOrUsername = DEFAULT_ROLE) {
  const username = usernameFor(roleOrUsername);
  const context = await request.newContext({ baseURL: BASE_URL });
  try {
    const csrfHeaders = await loginContext(context, username, PASSWORD);

    async function rawResult(response) {
      const text = await response.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: response.status(), ok: response.ok(), body, text };
    }

    // B75: raw request helpers keep the HTTP status available so permission
    // tests can assert 403 without bodyOf throwing.
    async function rawGet(path) {
      const response = await context.get(`/api${path}`);
      return rawResult(response);
    }

    async function rawPost(path, data) {
      const response = await context.post(`/api${path}`, {
        data,
        headers: csrfHeaders,
      });
      return rawResult(response);
    }

    // B89: generic raw helpers so the extended E2E specs can exercise PUT /
    // PATCH / DELETE / multipart endpoints without adding one helper per
    // endpoint. They still go through the public HTTP API.
    async function rawJson(method, path, data) {
      const response = await context.fetch(`/api${path}`, {
        method,
        data,
        headers: csrfHeaders,
      });
      return rawResult(response);
    }

    async function rawUpload(path, multipart) {
      const response = await context.post(`/api${path}`, {
        headers: csrfHeaders,
        multipart,
      });
      return rawResult(response);
    }


    return {
      dispose: () => context.dispose(),
      rawGet,
      rawPost,
      rawJson,
      rawUpload,
    };
  } catch (error) {
    await context.dispose();
    throw error;
  }
}

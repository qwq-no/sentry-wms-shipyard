'use strict';

const DEFAULT_API_BASE = 'http://127.0.0.1:5000/api';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniqueSuffix(prefix) {
  return `F90-${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
}

class ApiClient {
  constructor({ baseUrl = process.env.F90_API_BASE || DEFAULT_API_BASE } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = '';
    this.user = null;
  }

  async raw(method, path, { body, headers = {}, timeoutMs = 30000 } = {}) {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const auth = this.token ? { Authorization: `Bearer ${this.token}` } : {};
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const contentType = body === undefined || isFormData
      ? {}
      : { 'content-type': 'application/json' };
    try {
      const response = await fetch(url, {
        method,
        headers: { ...contentType, ...auth, ...headers },
        body: body === undefined ? undefined : (isFormData ? body : JSON.stringify(body)),
        signal: controller.signal,
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return {
        status: response.status,
        ok: response.ok,
        data,
        text,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async login(username, password = process.env.F90_DEMO_PASSWORD) {
    if (!password) throw new Error('缺少环境变量 F90_DEMO_PASSWORD');
    const response = await this.raw('POST', '/auth/login', {
      body: { username, password },
    });
    if (!response.ok || !response.data?.token) {
      throw new Error(`API 登录失败 ${username}: HTTP ${response.status} ${response.text.slice(0, 200)}`);
    }
    this.token = response.data.token;
    this.user = response.data.user;
    return response.data;
  }

  async get(path) {
    const response = await this.raw('GET', path);
    if (!response.ok) {
      throw new Error(`GET ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async post(path, body = {}) {
    const response = await this.raw('POST', path, { body });
    if (!response.ok) {
      throw new Error(`POST ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async put(path, body = {}) {
    const response = await this.raw('PUT', path, { body });
    if (!response.ok) {
      throw new Error(`PUT ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async upload(path, fields, file) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      form.append(key, String(value));
    }
    form.append('file', new Blob([file.buffer], { type: file.mimeType }), file.name);
    const response = await this.raw('POST', path, { body: form });
    if (!response.ok) {
      throw new Error(`UPLOAD ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }
}

module.exports = {
  ApiClient,
  sleep,
  uniqueSuffix,
};

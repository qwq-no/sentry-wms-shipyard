/**
 * P1a page-translation tests (batch 03-F).
 *
 * Locks the language contract for the pages translated in this batch:
 * Users, AuditLog and Inventory render Chinese under the default locale
 * and switch to English when the locale changes. The shared i18n
 * instance is initialised from src/test/setup.js.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api.js', () => {
  const ok = (body) => Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  });
  return {
    api: {
      get: vi.fn((url) => {
        if (url.includes('/admin/users/role-templates')) return ok({});
        if (url.includes('/admin/users')) return ok({ users: [] });
        if (url.includes('/admin/warehouses')) return ok({ warehouses: [] });
        if (url.includes('/admin/bins')) return ok({ bins: [] });
        if (url.includes('/admin/inventory')) {
          return ok({ inventory: [], page: 1, pages: 0, total: 0, per_page: 50 });
        }
        if (url.includes('/admin/audit-log')) {
          return ok({ entries: [], page: 1, pages: 0, total: 0, per_page: 50 });
        }
        if (url.includes('/admin/items')) return ok({ items: [] });
        if (url.includes('/admin/purchase-orders')) {
          return ok({ purchase_orders: [], page: 1, pages: 0, total: 0, per_page: 50 });
        }
        return ok({});
      }),
      post: vi.fn(() => ok({})),
      put: vi.fn(() => ok({})),
      delete: vi.fn(() => ok({})),
    },
  };
});

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { user_id: 1, role: 'ADMIN' } }),
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: 1 }),
}));

import { changeLocale } from '../i18n/index.js';
import Users from '../pages/Users.jsx';
import AuditLog from '../pages/AuditLog.jsx';
import Inventory from '../pages/Inventory.jsx';
import Dashboard from '../pages/Dashboard.jsx';
import Tokens from '../pages/Tokens.jsx';
import Webhooks from '../pages/Webhooks.jsx';
import Items from '../pages/Items.jsx';
import Settings from '../pages/Settings.jsx';
import PurchaseOrders from '../pages/PurchaseOrders.jsx';
import Receiving from '../pages/Receiving.jsx';

function renderPage(node) {
  return render(<MemoryRouter>{node}</MemoryRouter>);
}

beforeEach(async () => {
  localStorage.clear();
  await changeLocale('zh-CN');
});

describe('P1a page translations', () => {
  it('Users renders its title and primary action in zh, then en', async () => {
    renderPage(<Users />);

    expect(await screen.findByRole('heading', { name: '用户' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建用户' })).toBeInTheDocument();
    expect(screen.getByText('未找到用户')).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Users' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New User' })).toBeInTheDocument();
    expect(screen.getByText('No users found')).toBeInTheDocument();
  });

  it('AuditLog renders its title and tabs in zh, then en', async () => {
    renderPage(<AuditLog />);

    expect(await screen.findByRole('heading', { name: '审计日志' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '商品历史' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('输入 SKU 或商品名称（至少 2 个字符）')).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Audit log' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Item History' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Type SKU or item name (min 2 chars)')).toBeInTheDocument();
  });

  it('Inventory renders its title and column headers in zh, then en', async () => {
    renderPage(<Inventory />);

    expect(await screen.findByRole('heading', { name: '库存' })).toBeInTheDocument();
    expect(screen.getByText('在手数量')).toBeInTheDocument();
    expect(screen.getByText('最近盘点')).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    await waitFor(() => {
      expect(screen.getByText('On Hand')).toBeInTheDocument();
    });
    expect(screen.getByRole('heading', { name: 'Inventory' })).toBeInTheDocument();
    expect(screen.getByText('Last Counted')).toBeInTheDocument();
  });

  it('Dashboard renders its title, tabs and range presets in zh, then en', async () => {
    renderPage(<Dashboard />);

    expect(await screen.findByRole('heading', { name: '仪表盘' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '绩效' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '本地自提' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '今天' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Dashboard' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Productivity' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Today' })).toBeInTheDocument();
  });

  it('Tokens renders its title and primary action in zh, then en', async () => {
    renderPage(<Tokens />);

    expect(await screen.findByRole('heading', { name: 'API 令牌' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建令牌' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'API tokens' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New token' })).toBeInTheDocument();
  });

  it('Webhooks renders its title and primary action in zh, then en', async () => {
    renderPage(<Webhooks />);

    expect(await screen.findByRole('heading', { name: 'Webhook 订阅' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建 Webhook' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Webhooks' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New webhook' })).toBeInTheDocument();
  });

  it('Items renders its title and primary action in zh, then en', async () => {
    renderPage(<Items />);

    expect(await screen.findByRole('heading', { name: '商品' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建商品' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Items' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New Item' })).toBeInTheDocument();
  });

  it('Settings renders its title and save action in zh, then en', async () => {
    renderPage(<Settings />);

    expect(await screen.findByRole('heading', { name: '设置' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '保存设置' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Settings' })).toBeInTheDocument();
  });

  it('PurchaseOrders renders its title in zh, then en', async () => {
    renderPage(<PurchaseOrders />);

    expect(await screen.findByRole('heading', { name: '采购订单' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Purchase Orders' })).toBeInTheDocument();
  });

  it('Receiving renders its title in zh, then en', async () => {
    renderPage(<Receiving />);

    expect(await screen.findByRole('heading', { name: '收货' })).toBeInTheDocument();

    await act(async () => { await changeLocale('en'); });

    expect(screen.getByRole('heading', { name: 'Receiving' })).toBeInTheDocument();
  });
});

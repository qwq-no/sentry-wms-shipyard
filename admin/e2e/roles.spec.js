import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';

// F158/F161: role matrix for the admin E2E. These tests assert navigation
// visibility, the new default landing and a denied write to the retained
// pre-warehouse API. The dev database is restored by tools/e2e_ui/run.ps1
// after the run.
test.describe.configure({ mode: 'serial' });

const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = process.env.E2E_STATE_DIR
  || path.join(ADMIN_ROOT, '.run', 'e2e-ui');

const SIDEBAR_LINKS = {
  arrivals: '前置仓到货',
  locations: '在库状态',
  counting: '前置仓清点',
  auditLog: '审计日志',
  users: '用户',
  masterData: '基础数据',
};
const PREWAREHOUSE_LINKS = [
  SIDEBAR_LINKS.arrivals,
  SIDEBAR_LINKS.locations,
  SIDEBAR_LINKS.counting,
];
const WHITELIST_LINKS = [
  ...PREWAREHOUSE_LINKS,
  SIDEBAR_LINKS.auditLog,
  SIDEBAR_LINKS.users,
  SIDEBAR_LINKS.masterData,
];

// B86 legacy WMS labels plus F158 retired ticket labels. None may render.
const HIDDEN_LEGACY_LINKS = [
  '仪表盘',
  '工作台',
  '库存',
  '盘点',
  '盘点审批',
  '采购订单',
  '收货',
  '上架',
  '销售订单',
  '收银销售',
  '风险订单',
  '缺货补单',
  '拣货单',
  '退货',
  '拣货批次',
  '商品',
  '供应商',
  '库存调整',
  '库存调拨',
  '调拨单',
  'API 令牌',
  '入库动态',
  '消费组',
  'Webhook',
  '渠道',
  '通知',
  '导入',
  '集成',
  '设置',
  '船厂库存看板',
  '船厂报表',
  '船厂正式出库',
  '船厂入库导入',
  '入库分配确认',
  '入库异常处理',
  '船号与区域配置',
  '待实收同名货池',
];

const ROLE_CASES = [
  {
    role: 'admin',
    visible: WHITELIST_LINKS,
    noPages: false,
  },
  {
    role: 'manager',
    // SHIPYARD_MANAGER still carries stale inventory/shipyard-outbound keys;
    // only inbound (new pages) and audit-log remain relevant.
    visible: [...PREWAREHOUSE_LINKS, SIDEBAR_LINKS.auditLog],
    noPages: false,
  },
  {
    role: 'receiver',
    visible: PREWAREHOUSE_LINKS,
    noPages: false,
  },
  {
    role: 'outbound',
    // Only old dashboard/inventory/shipyard-outbound keys: no inbound grant,
    // so the role must stay on the explicit no-pages landing.
    visible: [],
    noPages: true,
  },
  {
    role: 'viewer',
    visible: [...PREWAREHOUSE_LINKS, SIDEBAR_LINKS.auditLog],
    noPages: false,
  },
];

function clearCachedSession(role) {
  const cacheFile = path.join(STATE_DIR, `${role}.json`);
  if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile, { force: true });
}

// Exercise the real login page, not another account's cached storageState.
async function loginFresh(page, role) {
  await page.context().clearCookies();
  clearCachedSession(role);
  await loginAs(page, role);
}

for (const roleCase of ROLE_CASES) {
  test(`F158 角色 ${roleCase.role}：真实登录、新默认落点与侧栏门禁`, async ({ page }) => {
    await loginFresh(page, roleCase.role);
    if (roleCase.noPages) {
      await expect(page).toHaveURL(/\/$/);
      await expect(
        page.getByText('当前账号没有可用的管理端页面，请使用小程序作业。', { exact: true }),
      ).toBeVisible();
      for (const link of PREWAREHOUSE_LINKS) {
        await expect(page.getByRole('heading', { name: link, exact: true })).toHaveCount(0);
      }
    } else {
      await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
      await expect(
        page.getByRole('heading', { name: '前置仓到货', exact: true }),
      ).toBeVisible();
    }
    await expect(page.getByText('无权限访问，请联系管理员')).toHaveCount(0);
    await expect(page.locator('span.topbar-wh-picker')).toContainText('APT-LAB');

    const sidebar = page.locator('nav.sidebar');
    for (const name of roleCase.visible) {
      await expect(sidebar.getByRole('link', { name, exact: true })).toBeVisible();
    }
    const hidden = [
      ...WHITELIST_LINKS.filter((name) => !roleCase.visible.includes(name)),
      ...HIDDEN_LEGACY_LINKS,
    ];
    for (const name of hidden) {
      await expect(sidebar.getByRole('link', { name, exact: true })).toHaveCount(0);
    }
  });
}

test('旧 WMS 隐藏路径直接访问时回到新默认落地页', async ({ page }) => {
  await loginFresh(page, 'manager');

  const hiddenPaths = [
    { path: '/sales-orders', role: 'heading', name: '销售单' },
    { path: '/cycle-counts', role: 'button', name: '新建盘点' },
    { path: '/settings', role: 'heading', name: '设置' },
    { path: '/inventory', role: 'heading', name: '库存' },
    { path: '/data/preferred-bins', role: 'heading', name: '首选库位' },
    { path: '/shipyard-acceptance', role: 'heading', name: '到货验收单' },
    { path: '/shipyard-workbench', role: 'heading', name: '船厂工作台' },
    { path: '/picking-tickets/print-all' },
    { path: '/returns/rma' },
  ];

  for (const hidden of hiddenPaths) {
    await page.goto(hidden.path);
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await expect(
      page.getByRole('heading', { name: '前置仓到货', exact: true }),
    ).toBeVisible();
    if (hidden.role) {
      await expect(
        page.getByRole(hidden.role, { name: hidden.name, exact: true }),
      ).toHaveCount(0);
    }
  }
});

async function prewarehouseSnapshot(manager) {
  const objects = await manager.rawGet('/shipyard/prewarehouse/in-stock-objects?warehouse_id=1&limit=200');
  const locations = await manager.rawGet('/shipyard/prewarehouse/in-stock-locations?warehouse_id=1');
  expect(objects.status, objects.text).toBe(200);
  expect(locations.status, locations.text).toBe(200);
  return { objects: objects.body, locations: locations.body };
}

test('越权 API：RECEIVER 不能导入前置仓交货明细，返回 403 且前置仓数据不变', async () => {
  const manager = await createApi('manager');
  const receiver = await createApi('receiver');
  try {
    const before = await prewarehouseSnapshot(manager);
    const response = await receiver.rawPost(
      '/shipyard/prewarehouse/imports',
      {},
    );
    expect(response.status, response.text).toBe(403);

    expect(await prewarehouseSnapshot(manager)).toEqual(before);
  } finally {
    await receiver.dispose();
    await manager.dispose();
  }
});

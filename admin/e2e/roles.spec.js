import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';

// B75: role matrix for the admin E2E. These tests are read-only: they assert
// navigation visibility, write-button gates and backend permission denials.
// The dev database is restored by tools/e2e_ui/run.ps1 after the run.
test.describe.configure({ mode: 'serial' });

const ADMIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = process.env.E2E_STATE_DIR
  || path.join(ADMIN_ROOT, '.run', 'e2e-ui');

const SIDEBAR_LINKS = {
  workbench: '工作台',
  inventory: '船厂库存看板',
  reports: '船厂报表',
  outbound: '船厂正式出库',
  inboundImport: '船厂入库导入',
  inboundBatches: '入库分配确认',
  inboundExceptions: '入库异常处理',
  acceptance: '到货验收单',
  settings: '船号与区域配置',
  auditLog: '审计日志',
  users: '用户',
  masterData: '基础数据',
};

// B86: legacy WMS navigation labels must never render for any role.
const HIDDEN_LEGACY_LINKS = [
  '仪表盘',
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
];

// B86 role facts: visible/absent links per seeded account after hiding the
// legacy WMS pages. RECEIVER keeps only the old inbound dashboard grant, so it
// has no whitelisted admin page and sees the no-access message instead.
const ROLE_CASES = [
  {
    role: 'admin',
    visible: [
      SIDEBAR_LINKS.workbench,
      SIDEBAR_LINKS.inventory,
      SIDEBAR_LINKS.reports,
      SIDEBAR_LINKS.outbound,
      SIDEBAR_LINKS.inboundImport,
      SIDEBAR_LINKS.inboundBatches,
      SIDEBAR_LINKS.inboundExceptions,
      SIDEBAR_LINKS.acceptance,
      SIDEBAR_LINKS.settings,
      SIDEBAR_LINKS.auditLog,
      SIDEBAR_LINKS.users,
      SIDEBAR_LINKS.masterData,
    ],
    hidden: [],
    noPages: false,
  },
  {
    role: 'manager',
    visible: [
      SIDEBAR_LINKS.workbench,
      SIDEBAR_LINKS.inventory,
      SIDEBAR_LINKS.reports,
      SIDEBAR_LINKS.outbound,
      SIDEBAR_LINKS.inboundImport,
      SIDEBAR_LINKS.inboundBatches,
      SIDEBAR_LINKS.inboundExceptions,
      SIDEBAR_LINKS.acceptance,
      SIDEBAR_LINKS.settings,
      SIDEBAR_LINKS.auditLog,
    ],
    hidden: [SIDEBAR_LINKS.users, SIDEBAR_LINKS.masterData],
    noPages: false,
  },
  {
    role: 'receiver',
    visible: [],
    hidden: Object.values(SIDEBAR_LINKS),
    noPages: true,
  },
  {
    role: 'outbound',
    visible: [SIDEBAR_LINKS.inventory, SIDEBAR_LINKS.outbound],
    hidden: [
      SIDEBAR_LINKS.workbench,
      SIDEBAR_LINKS.reports,
      SIDEBAR_LINKS.inboundImport,
      SIDEBAR_LINKS.inboundBatches,
      SIDEBAR_LINKS.inboundExceptions,
      SIDEBAR_LINKS.acceptance,
      SIDEBAR_LINKS.settings,
      SIDEBAR_LINKS.auditLog,
      SIDEBAR_LINKS.users,
      SIDEBAR_LINKS.masterData,
    ],
    noPages: false,
  },
  {
    role: 'viewer',
    visible: [
      SIDEBAR_LINKS.inventory,
      SIDEBAR_LINKS.outbound,
      SIDEBAR_LINKS.inboundExceptions,
      SIDEBAR_LINKS.auditLog,
    ],
    hidden: [
      SIDEBAR_LINKS.workbench,
      SIDEBAR_LINKS.reports,
      SIDEBAR_LINKS.inboundImport,
      SIDEBAR_LINKS.inboundBatches,
      SIDEBAR_LINKS.acceptance,
      SIDEBAR_LINKS.settings,
      SIDEBAR_LINKS.users,
      SIDEBAR_LINKS.masterData,
    ],
    noPages: false,
  },
];

function clearCachedSession(role) {
  const cacheFile = path.join(STATE_DIR, `${role}.json`);
  if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile, { force: true });
}

// The task book asks these role cases to exercise the real login page, not a
// cached storageState. Removing the cache and cookies forces loginAs down the
// form-submit path for each role.
async function loginFresh(page, role) {
  await page.context().clearCookies();
  clearCachedSession(role);
  await loginAs(page, role);
}

async function findGateFixture() {
  const api = await createApi('manager');
  try {
    const tickets = await api.listTickets({ status: 'IN_STOCK' });
    const ticket = (tickets.items || []).find((row) => row.pallet_count > 0);
    if (!ticket) throw new Error('没有可用的 IN_STOCK 且有托票');

    const ordersResponse = await api.rawGet(
      '/shipyard/outbound/orders?warehouse_id=1&limit=200',
    );
    expect(ordersResponse.status).toBe(200);
    const order = (ordersResponse.body?.orders || []).find(
      (row) => row.status === 'LOADED',
    );
    if (!order) throw new Error('没有可用的 LOADED 出库单');
    return { ticket, order };
  } finally {
    await api.dispose();
  }
}

let gateFixture;
test.beforeAll(async () => {
  gateFixture = await findGateFixture();
});

async function openTicketDetail(page, ticketNo) {
  await page.getByRole('link', { name: SIDEBAR_LINKS.inventory, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await page.getByLabel('搜索票货').fill(ticketNo);
  const row = page
    .locator('section.shipyard-ticket-list tbody tr')
    .filter({ hasText: ticketNo })
    .first();
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();

  const modal = page.locator('.modal').filter({
    has: page.getByRole('heading', { name: `票货 ${ticketNo}`, exact: true }),
  });
  await expect(modal).toBeVisible();
  return modal;
}

async function closeModal(modal) {
  await modal.locator('.modal-close').click();
  await expect(modal).toHaveCount(0);
}

async function openOrderDetail(page, orderNo) {
  const existingDetail = page.getByRole('dialog', { name: /^正式出库单 · / });
  if (await existingDetail.count()) {
    await existingDetail.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(existingDetail).toHaveCount(0);
  }
  await page.getByRole('link', { name: SIDEBAR_LINKS.outbound, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-outbound$/);
  await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();

  const ordersSection = page
    .getByRole('heading', { name: '正式出库任务与装车' })
    .locator('xpath=ancestor::section[1]');
  const orderRow = ordersSection.locator('tbody tr').filter({ hasText: orderNo });
  await expect(orderRow).toBeVisible({ timeout: 20000 });
  await orderRow.getByRole('button', { name: '查看任务' }).click();

  const detailHeading = page.getByRole('heading', {
    name: `正式出库单 · ${orderNo}`,
    exact: true,
  });
  await expect(detailHeading).toBeVisible({ timeout: 15000 });
  return detailHeading.locator('xpath=ancestor::*[@role="dialog"][1]');
}

for (const roleCase of ROLE_CASES) {
  test(`角色 ${roleCase.role}：真实登录、仓库选择器与侧栏门禁`, async ({ page }) => {
    await loginFresh(page, roleCase.role);
    if (roleCase.noPages) {
      await expect(page).toHaveURL(/\/$/);
      await expect(
        page.getByText('当前账号没有可用的管理端页面，请使用小程序作业。', { exact: true }),
      ).toBeVisible();
    } else if (roleCase.role === 'admin' || roleCase.role === 'manager') {
      // F100 default landing: supervisors land on the read-only workbench.
      await expect(page).toHaveURL(/\/shipyard-workbench$/);
      await expect(page.getByRole('heading', { name: '船厂工作台', exact: true }))
        .toBeVisible();
    } else {
      // Other roles keep the B86 landing (Shipyard Inventory).
      await expect(page).toHaveURL(/\/shipyard-inventory$/);
      await expect(page.getByRole('heading', { name: '船厂库存看板', exact: true }))
        .toBeVisible();
    }
    await expect(page.getByText('无权限访问，请联系管理员')).toHaveCount(0);
    await expect(page.locator('span.topbar-wh-picker')).toContainText('APT-LAB');

    // F100: the workbench quick entry "库存" shares its label with a legacy
    // sidebar label, so sidebar visibility assertions are scoped to the nav.
    const sidebar = page.locator('nav.sidebar');
    for (const name of roleCase.visible) {
      await expect(sidebar.getByRole('link', { name, exact: true })).toBeVisible();
    }
    for (const name of [...roleCase.hidden, ...HIDDEN_LEGACY_LINKS]) {
      await expect(sidebar.getByRole('link', { name, exact: true })).toHaveCount(0);
    }
  });
}

test('隐藏的旧 WMS 路径直接访问时重定向到默认落地页', async ({ page }) => {
  await loginFresh(page, 'manager');

  const hiddenPaths = [
    { path: '/sales-orders', role: 'heading', name: '销售单' },
    { path: '/cycle-counts', role: 'button', name: '新建盘点' },
    { path: '/settings', role: 'heading', name: '设置' },
    { path: '/inventory', role: 'heading', name: '库存' },
    { path: '/data/preferred-bins', role: 'heading', name: '首选库位' },
    { path: '/picking-tickets/print-all' },
    { path: '/returns/rma' },
  ];

  for (const hidden of hiddenPaths) {
    await page.goto(hidden.path);
    // F100: the manager's default landing is the workbench.
    await expect(page).toHaveURL(/\/shipyard-workbench$/);
    await expect(page.getByRole('heading', { name: '船厂工作台', exact: true }))
      .toBeVisible();
    if (hidden.role) {
      await expect(
        page.getByRole(hidden.role, { name: hidden.name, exact: true }),
      ).toHaveCount(0);
    }
  }
});

for (const role of ['outbound', 'viewer']) {
  test(`写入口门禁：${role.toUpperCase()} 无拆票/撤销装车/退回入库`, async ({ page }) => {
    const { ticket, order } = gateFixture;
    await loginFresh(page, role);

    const ticketModal = await openTicketDetail(page, ticket.ticket_no);
    await expect(
      ticketModal.getByRole('button', { name: '拆票', exact: true }),
    ).toHaveCount(0);
    await closeModal(ticketModal);

    const detail = await openOrderDetail(page, order.outbound_order_no);
    await expect(
      detail.getByRole('button', { name: '撤销装车', exact: true }),
    ).toHaveCount(0);
    await expect(
      detail.getByRole('button', { name: '退回入库', exact: true }),
    ).toHaveCount(0);
  });
}

test('写入口门禁：ADMIN 同一票据与装车单可见三个写按钮', async ({ page }) => {
  const { ticket, order } = gateFixture;
  await loginFresh(page, 'admin');

  const ticketModal = await openTicketDetail(page, ticket.ticket_no);
  await expect(
    ticketModal.getByRole('button', { name: '拆票', exact: true }),
  ).toBeVisible();
  await closeModal(ticketModal);

  const detail = await openOrderDetail(page, order.outbound_order_no);
  await expect(
    detail.getByRole('button', { name: '撤销装车', exact: true }),
  ).toBeVisible();
  await expect(
    detail.getByRole('button', { name: '退回入库', exact: true }),
  ).toBeVisible();
});

for (const role of ['outbound', 'viewer']) {
  test(`B88 只读角色 ${role.toUpperCase()} 在正式出库页看不到上传区与确认按钮，仍能查看清单`, async ({ page }) => {
    const api = await createApi();
    let manifest;
    try {
      const tickets = await api.listTickets({ status: 'IN_STOCK' });
      const ticket = (tickets.items || []).find(
        (row) => row.production_drawing_no && row.pallet_count > 0,
      );
      expect(ticket, '需要一张 IN_STOCK 票货生成 PARSED 清单').toBeTruthy();
      manifest = await api.createParsedManifest(ticket.ticket_id);
    } finally {
      await api.dispose();
    }

    await loginFresh(page, role);
    await page.getByRole('link', { name: SIDEBAR_LINKS.outbound, exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-outbound$/);
    await expect(
      page.getByRole('heading', { name: '导入正式出库清单', exact: true }),
    ).toBeVisible();

    await expect(page.locator('.shipyard-dropzone')).toHaveCount(0);
    await expect(page.locator('#shipyard-formal-outbound-file')).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '识别并匹配库存', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '手工出库单', exact: true }),
    ).toHaveCount(0);

    const formalSection = page
      .getByRole('heading', { name: '导入正式出库清单', exact: true })
      .locator('xpath=ancestor::section[1]');
    const row = formalSection.locator('tbody tr').filter({ hasText: manifest.manifest_no });
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.getByRole('button', { name: '查看', exact: true }).click();
    await expect(page.getByRole('heading', {
      name: `正式出库清单预览 · ${manifest.manifest_no}`,
      exact: true,
    })).toBeVisible();
    await expect(
      page.getByRole('button', { name: '确认并生成正式出库单', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: '下载原文件', exact: true }),
    ).toBeVisible();
  });
}

function ticketSnapshots(items) {
  return (items || [])
    .map((row) => ({
      ticket_id: row.ticket_id,
      ticket_no: row.ticket_no,
      status: row.status,
      pallet_count: row.pallet_count,
      tag_suffixes: row.tag_suffixes,
      on_hand_quantity: row.on_hand_quantity,
    }))
    .sort((left, right) => left.ticket_id.localeCompare(right.ticket_id));
}

test('越权 API：RECEIVER 读取库存票返回 403 且数据不变', async () => {
  const manager = await createApi('manager');
  const receiver = await createApi('receiver');
  try {
    const before = await manager.listTickets({});
    const response = await receiver.rawGet(
      '/shipyard/inventory/tickets?warehouse_id=1',
    );
    expect(response.status).toBe(403);

    const after = await manager.listTickets({});
    expect(ticketSnapshots(after.items)).toEqual(ticketSnapshots(before.items));
  } finally {
    await receiver.dispose();
    await manager.dispose();
  }
});

test('越权 API：VIEWER 拆票返回 403 且原票未变、无新票', async () => {
  const manager = await createApi('manager');
  const viewer = await createApi('viewer');
  try {
    const beforeList = await manager.listTickets({ status: 'IN_STOCK' });
    const candidate = (beforeList.items || []).find(
      (row) => row.pallet_count > 0,
    );
    if (!candidate) throw new Error('没有可用的 IN_STOCK 且有托票');

    const before = await manager.getTicket(candidate.ticket_id);
    const suffix = before.pallets?.[0]?.tag_suffix
      || before.tag_suffixes?.[0];
    expect(suffix).toBeTruthy();

    const response = await viewer.rawPost(
      `/shipyard/inbound/tickets/${candidate.ticket_id}/split`,
      {
        tag_suffixes: [suffix],
        reason: 'B75 越权拆票应被拒绝',
      },
    );
    expect(response.status).toBe(403);

    const after = await manager.getTicket(candidate.ticket_id);
    expect(after.status).toBe(before.status);
    expect(after.pallet_count).toBe(before.pallet_count);
    expect(after.tag_suffixes).toEqual(before.tag_suffixes);
    expect(after.on_hand_quantity).toBe(before.on_hand_quantity);

    const afterList = await manager.listTickets({ status: 'IN_STOCK' });
    expect(ticketSnapshots(afterList.items)).toEqual(
      ticketSnapshots(beforeList.items),
    );
  } finally {
    await viewer.dispose();
    await manager.dispose();
  }
});

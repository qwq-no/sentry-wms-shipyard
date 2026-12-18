import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: { get: vi.fn() },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

const authState = vi.hoisted(() => ({ user: { role: 'ADMIN' } }));

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import { api } from '../api.js';
import Sidebar from '../components/Sidebar.jsx';

// B86 whitelist: only the pages used by the shipyard workflow remain.
const WHITELIST_LINKS = [
  '工作台',
  '船厂库存看板',
  '船厂报表',
  '船厂正式出库',
  '船厂入库导入',
  '入库分配确认',
  '入库异常处理',
  '到货验收单',
  '船号与区域配置',
  '审计日志',
  '用户',
  '基础数据',
];

// Legacy WMS navigation labels that must never render again.
const HIDDEN_LINKS = [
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

function renderSidebar(user) {
  authState.user = user;
  return render(
    <MemoryRouter>
      <Sidebar />
    </MemoryRouter>,
  );
}

async function waitForSidebar() {
  await screen.findByRole('navigation');
}

function expectVisible(names) {
  for (const name of names) {
    expect(screen.getByRole('link', { name, exact: true })).toBeInTheDocument();
  }
}

function expectHidden(names) {
  for (const name of names) {
    expect(screen.queryByRole('link', { name, exact: true })).toBeNull();
  }
}

beforeEach(() => {
  authState.user = { role: 'ADMIN' };
  warehouseState.warehouseId = 1;
  api.get.mockReset();
  api.get.mockImplementation(() =>
    Promise.resolve({
      ok: false,
      status: 403,
      json: () => Promise.resolve({}),
    }),
  );
});

describe('侧栏页面权限过滤（B86 白名单）', () => {
  it('ADMIN 未提供 allowed_pages 时可见全部白名单页面，且不出现旧 WMS 菜单', async () => {
    renderSidebar({ role: 'ADMIN' });
    await waitForSidebar();

    expectVisible(WHITELIST_LINKS);
    expectHidden(HIDDEN_LINKS);
  });

  it('manager 六键：可见船厂 7 项与审计日志，无用户/基础数据/旧菜单', async () => {
    renderSidebar({
      role: 'SHIPYARD_MANAGER',
      allowed_pages: [
        'dashboard',
        'inventory',
        'inbound',
        'shipyard-outbound',
        'shipyard-settings',
        'audit-log',
      ],
    });
    await waitForSidebar();

    expectVisible([
      '工作台',
      '船厂库存看板',
      '船厂报表',
      '船厂正式出库',
      '船厂入库导入',
      '入库分配确认',
      '入库异常处理',
      '到货验收单',
      '船号与区域配置',
      '审计日志',
    ]);
    expectHidden(['用户', '基础数据', ...HIDDEN_LINKS]);
  });

  it('receiver 两键：只保留被隐藏的旧入库动态，白名单页全部不可见', async () => {
    renderSidebar({
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    });
    await waitForSidebar();

    expectHidden([...WHITELIST_LINKS, ...HIDDEN_LINKS]);
  });

  it('outbound 三键：只可见船厂库存看板与正式出库', async () => {
    renderSidebar({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    });
    await waitForSidebar();

    expectVisible(['船厂库存看板', '船厂正式出库']);
    expectHidden([
      ...WHITELIST_LINKS.filter(
        (name) => name !== '船厂库存看板' && name !== '船厂正式出库',
      ),
      ...HIDDEN_LINKS,
    ]);
  });

  it('viewer 五键：可见看板/出库/审计/入库异常处理，其余白名单页不可见', async () => {
    renderSidebar({
      role: 'VIEWER',
      allowed_pages: [
        'dashboard',
        'inventory',
        'inbound',
        'shipyard-outbound',
        'audit-log',
      ],
    });
    await waitForSidebar();

    expectVisible(['船厂库存看板', '船厂正式出库', '入库异常处理', '审计日志']);
    expectHidden([
      '工作台',
      '船厂报表',
      '船厂入库导入',
      '入库分配确认',
      '到货验收单',
      '船号与区域配置',
      '用户',
      '基础数据',
      ...HIDDEN_LINKS,
    ]);
  });

  it('pageKeys 按任一可见：只有 bins 时基础数据可见且无其它船厂页', async () => {
    renderSidebar({ role: 'USER', allowed_pages: ['bins'] });
    await waitForSidebar();

    expectVisible(['基础数据']);
    expectHidden([
      ...WHITELIST_LINKS.filter((name) => name !== '基础数据'),
      ...HIDDEN_LINKS,
    ]);
  });

  it('roles 限制仍生效：USER 有页面键也看不到仅主管入口，且首选库位无入口', async () => {
    renderSidebar({
      role: 'USER',
      allowed_pages: [
        'dashboard',
        'inventory',
        'inbound',
        'shipyard-outbound',
        'shipyard-settings',
        'audit-log',
        'warehouses',
        'bins',
        'zones',
        'preferred-bins',
      ],
    });
    await waitForSidebar();

    expectVisible([
      '船厂库存看板',
      '船厂正式出库',
      '船号与区域配置',
      '审计日志',
      '基础数据',
    ]);
    expectHidden([
      '工作台',
      '船厂报表',
      '船厂入库导入',
      '入库分配确认',
      '入库异常处理',
      '到货验收单',
      '用户',
      ...HIDDEN_LINKS,
    ]);
  });
});

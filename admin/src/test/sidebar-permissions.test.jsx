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

const HOME_LINK = '前置仓首页';
const INBOUND_LINKS = ['前置仓到货', '在库状态', '前置仓清点', '入库异常'];
const OUTBOUND_LINK = '前置仓出库';
const DAILY_NEEDS_LINK = '日需表';
const PREWAREHOUSE_LINKS = [HOME_LINK, ...INBOUND_LINKS, OUTBOUND_LINK, DAILY_NEEDS_LINK];

// F158: only the new pre-warehouse workflow, warehouse data, users and audit
// are rendered. Old ticket-page labels must never come back.
const WHITELIST_LINKS = [
  ...PREWAREHOUSE_LINKS,
  '基础数据',
  '用户',
  '审计日志',
];

const RETIRED_SHIPYARD_LINKS = [
  '船厂库存看板',
  '船厂报表',
  '船厂正式出库',
  '船厂入库导入',
  '入库分配确认',
  '入库异常处理',
  '船号与区域配置',
  '待实收同名货池',
];

// Legacy WMS navigation labels that must never render again.
const HIDDEN_LINKS = [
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
  ...RETIRED_SHIPYARD_LINKS,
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

describe('侧栏页面权限过滤（F158 白名单，F192 首页在首项，F195 日需表归出库权限）', () => {
  it('ADMIN 可见前置仓首页与六页、基础数据、用户与审计，旧票货和旧 WMS 菜单均不可见', async () => {
    renderSidebar({ role: 'ADMIN' });
    await waitForSidebar();

    expectVisible(WHITELIST_LINKS);
    expectHidden(HIDDEN_LINKS);
  });

  it('manager 凭 inbound 与 shipyard-outbound 见前置仓首页与六页及审计，不见用户/基础数据或旧票货', async () => {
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

    expectVisible([...PREWAREHOUSE_LINKS, '审计日志']);
    expectHidden(['用户', '基础数据', ...HIDDEN_LINKS]);
  });

  it('receiver 的 inbound 权限见首页与入库四页：无出库、审计、用户与基础数据', async () => {
    renderSidebar({
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    });
    await waitForSidebar();

    expectVisible([HOME_LINK, ...INBOUND_LINKS]);
    expectHidden([
      ...WHITELIST_LINKS.filter((name) => ![HOME_LINK, ...INBOUND_LINKS].includes(name)),
      ...HIDDEN_LINKS,
    ]);
  });

  it('outbound 只有 shipyard-outbound：显示首页、前置仓出库与日需表，不显示入库四页或旧票货', async () => {
    renderSidebar({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    });
    await waitForSidebar();

    expectVisible([HOME_LINK, OUTBOUND_LINK, DAILY_NEEDS_LINK]);
    expectHidden([
      ...WHITELIST_LINKS.filter((name) => ![HOME_LINK, OUTBOUND_LINK, DAILY_NEEDS_LINK].includes(name)),
      ...HIDDEN_LINKS,
    ]);
  });

  it('viewer 有 inbound 与 shipyard-outbound 时可见前置仓首页与六页及审计日志，其余入口不可见', async () => {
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

    expectVisible([...PREWAREHOUSE_LINKS, '审计日志']);
    expectHidden(['用户', '基础数据', ...HIDDEN_LINKS]);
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

  it('only inbound 不显示日需表，shipyard-outbound 单独授权即可显示且不借旧键', async () => {
    const first = renderSidebar({ role: 'RECEIVER', allowed_pages: ['inbound'] });
    await waitForSidebar();
    expect(screen.queryByRole('link', { name: DAILY_NEEDS_LINK, exact: true })).toBeNull();
    first.unmount();

    renderSidebar({ role: 'OUTBOUND', allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'] });
    await waitForSidebar();
    expect(screen.getByRole('link', { name: DAILY_NEEDS_LINK, exact: true }))
      .toHaveAttribute('href', '/shipyard-prewarehouse/daily-needs');
    expect(screen.queryByRole('link', { name: '用户', exact: true })).toBeNull();
    expect(screen.queryByRole('link', { name: '前置仓到货', exact: true })).toBeNull();
  });

  it('USER 仅有 inbound/audit-log/基础数据权限时只显示对应入口，不会借旧 keys 看到用户页', async () => {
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

    expectVisible([...PREWAREHOUSE_LINKS, '审计日志', '基础数据']);
    expectHidden(['用户', ...HIDDEN_LINKS]);
  });
});

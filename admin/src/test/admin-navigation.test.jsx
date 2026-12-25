import { describe, expect, it } from 'vitest';
import {
  canAccessPath,
  getLandingPath,
  HIDDEN_PATHS,
  visibleNavGroups,
} from '../navigation.js';

const MANAGER = {
  role: 'SHIPYARD_MANAGER',
  allowed_pages: [
    'dashboard',
    'inventory',
    'inbound',
    'shipyard-outbound',
    'shipyard-settings',
    'audit-log',
  ],
};

const allPaths = (user) => visibleNavGroups(user)
  .flatMap((group) => group.items.map((item) => item.to));

describe('管理端白名单与默认落地（B86）', () => {
  it('白名单只包含船厂页面、基础数据、用户与审计日志', () => {
    expect(allPaths({ role: 'ADMIN' })).toEqual([
      '/shipyard-inventory',
      '/shipyard-reports',
      '/shipyard-inbound',
      '/shipyard-inbound-batches',
      '/shipyard-inbound-exceptions',
      '/shipyard-prewarehouse',
      '/shipyard-prewarehouse/locations',
      '/shipyard-prewarehouse/pools',
      '/shipyard-prewarehouse/counting',
      '/shipyard-outbound',
      '/shipyard-settings',
      '/data',
      '/users',
      '/audit-log',
    ]);
  });

  it('ADMIN 默认落到船厂库存看板', () => {
    expect(getLandingPath({ role: 'ADMIN' })).toBe('/shipyard-inventory');
  });

  it('manager 默认落到船厂库存看板，且看不到用户/基础数据', () => {
    expect(getLandingPath(MANAGER)).toBe('/shipyard-inventory');
    expect(allPaths(MANAGER)).not.toContain('/users');
    expect(allPaths(MANAGER)).not.toContain('/data');
  });

  it('没有白名单页面时返回 null（RECEIVER）', () => {
    expect(getLandingPath({
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    })).toBeNull();
  });

  it('只有基础数据类页面键时落到第一个可读 tab，不落其未授权 tab', () => {
    expect(getLandingPath({ role: 'USER', allowed_pages: ['bins'] })).toBe('/data/bins');
    expect(getLandingPath({ role: 'USER', allowed_pages: ['zones'] })).toBe('/data/zones');
    expect(getLandingPath({
      role: 'USER',
      allowed_pages: ['warehouses', 'bins'],
    })).toBe('/data/warehouses');
  });

  it('非主管角色同样按白名单落到船厂库存看板', () => {
    expect(getLandingPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    })).toBe('/shipyard-inventory');
    expect(getLandingPath({
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound', 'audit-log'],
    })).toBe('/shipyard-inventory');
    expect(getLandingPath({ role: 'USER', allowed_pages: ['inventory'] })).toBe('/shipyard-inventory');
  });

  it('按任务书顺序优先选择可用页，而不是按侧栏分组顺序', () => {
    expect(getLandingPath({
      role: 'USER',
      allowed_pages: ['audit-log', 'shipyard-outbound', 'inventory'],
    })).toBe('/shipyard-inventory');
    expect(getLandingPath({
      role: 'USER',
      allowed_pages: ['audit-log', 'shipyard-outbound'],
    })).toBe('/shipyard-outbound');
    expect(getLandingPath({
      role: 'USER',
      allowed_pages: ['audit-log', 'users'],
    })).toBe('/users');
    expect(getLandingPath({
      role: 'USER',
      allowed_pages: ['audit-log'],
    })).toBe('/audit-log');
  });
});

describe('F92 直达路由与旧路径拦截', () => {
  it('A04 /dashboard 加入隐藏路径重定向', () => {
    expect(HIDDEN_PATHS).toContain('/dashboard');
  });

  it('R03 直达路由按导航可见性放行或拦截', () => {
    const outboundOnly = {
      role: 'OUTBOUND',
      allowed_pages: ['shipyard-outbound'],
    };
    expect(canAccessPath(outboundOnly, '/shipyard-outbound')).toBe(true);
    expect(canAccessPath(outboundOnly, '/shipyard-reports')).toBe(false);
    expect(canAccessPath(outboundOnly, '/shipyard-inbound')).toBe(false);

    const viewer = { role: 'VIEWER', allowed_pages: ['shipyard-outbound'] };
    expect(canAccessPath(viewer, '/shipyard-outbound')).toBe(true);
    expect(canAccessPath(viewer, '/shipyard-reports')).toBe(false);

    const receiver = { role: 'RECEIVER', allowed_pages: [] };
    expect(canAccessPath(receiver, '/shipyard-inbound')).toBe(false);
    expect(canAccessPath(receiver, '/shipyard-outbound')).toBe(false);
    expect(HIDDEN_PATHS).toContain('/shipyard-acceptance');
    expect(allPaths({ role: 'ADMIN' })).not.toContain('/shipyard-acceptance');

    expect(canAccessPath({ role: 'ADMIN' }, '/shipyard-reports')).toBe(true);
    expect(canAccessPath({ role: 'ADMIN' }, '/users')).toBe(true);
    expect(canAccessPath(MANAGER, '/shipyard-reports')).toBe(true);
    expect(canAccessPath(MANAGER, '/users')).toBe(false);
    expect(canAccessPath(MANAGER, '/data')).toBe(false);
  });

  it('F123 工作台已下线：旧路径隐藏重定向且所有角色侧栏无入口', () => {
    expect(HIDDEN_PATHS).toContain('/shipyard-workbench');
    const roles = [
      { role: 'ADMIN' },
      MANAGER,
      { role: 'OUTBOUND', allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'] },
      { role: 'VIEWER', allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound', 'audit-log'] },
      { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] },
    ];
    for (const user of roles) {
      expect(allPaths(user)).not.toContain('/shipyard-workbench');
    }
  });

  it('F104 入库分配确认按 inbound 页键仅对 ADMIN/SHIPYARD_MANAGER 开放', () => {
    expect(canAccessPath({ role: 'ADMIN' }, '/shipyard-inbound-batches')).toBe(true);
    expect(canAccessPath(MANAGER, '/shipyard-inbound-batches')).toBe(true);
    expect(allPaths(MANAGER)).toContain('/shipyard-inbound-batches');
    expect(allPaths({ role: 'ADMIN' })).toContain('/shipyard-inbound-batches');
    expect(canAccessPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    }, '/shipyard-inbound-batches')).toBe(false);
    expect(canAccessPath({
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound'],
    }, '/shipyard-inbound-batches')).toBe(false);
    expect(canAccessPath({
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    }, '/shipyard-inbound-batches')).toBe(false);
  });

  it('F111 入库异常处理按 inbound 页键对 ADMIN/SHIPYARD_MANAGER/VIEWER 开放', () => {
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound', 'audit-log'],
    };
    expect(canAccessPath({ role: 'ADMIN' }, '/shipyard-inbound-exceptions')).toBe(true);
    expect(canAccessPath(MANAGER, '/shipyard-inbound-exceptions')).toBe(true);
    expect(canAccessPath(viewer, '/shipyard-inbound-exceptions')).toBe(true);
    expect(allPaths({ role: 'ADMIN' })).toContain('/shipyard-inbound-exceptions');
    expect(allPaths(MANAGER)).toContain('/shipyard-inbound-exceptions');
    expect(allPaths(viewer)).toContain('/shipyard-inbound-exceptions');
    expect(canAccessPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound'],
    }, '/shipyard-inbound-exceptions')).toBe(false);
    expect(canAccessPath({
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    }, '/shipyard-inbound-exceptions')).toBe(false);
    expect(canAccessPath({
      role: 'USER',
      allowed_pages: ['inbound'],
    }, '/shipyard-inbound-exceptions')).toBe(false);
  });

  it('F135 前置仓到货复用 inbound 页键，不增加新权限也不改变默认落地', () => {
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound'],
    };
    const receiver = {
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    };
    expect(canAccessPath(MANAGER, '/shipyard-prewarehouse')).toBe(true);
    expect(canAccessPath(viewer, '/shipyard-prewarehouse')).toBe(true);
    expect(canAccessPath(receiver, '/shipyard-prewarehouse')).toBe(true);
    expect(allPaths(MANAGER)).toContain('/shipyard-prewarehouse');
    expect(canAccessPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    }, '/shipyard-prewarehouse')).toBe(false);
    expect(getLandingPath({ role: 'ADMIN' })).toBe('/shipyard-inventory');
    expect(getLandingPath(MANAGER)).toBe('/shipyard-inventory');
    expect(getLandingPath(receiver)).toBeNull();
  });

  it('F144 在库状态复用 inbound 页键，不增加新权限也不改变默认落地', () => {
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound'],
    };
    const receiver = {
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    };
    expect(canAccessPath(MANAGER, '/shipyard-prewarehouse/locations')).toBe(true);
    expect(canAccessPath(viewer, '/shipyard-prewarehouse/locations')).toBe(true);
    expect(canAccessPath(receiver, '/shipyard-prewarehouse/locations')).toBe(true);
    expect(allPaths(MANAGER)).toContain('/shipyard-prewarehouse/locations');
    expect(canAccessPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    }, '/shipyard-prewarehouse/locations')).toBe(false);
    expect(getLandingPath({ role: 'ADMIN' })).toBe('/shipyard-inventory');
    expect(getLandingPath(MANAGER)).toBe('/shipyard-inventory');
    expect(getLandingPath(receiver)).toBeNull();
  });

  it('F147 待实收同名货池复用 inbound 页键，不增加新权限也不改变默认落地', () => {
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound'],
    };
    const receiver = {
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    };
    expect(canAccessPath(MANAGER, '/shipyard-prewarehouse/pools')).toBe(true);
    expect(canAccessPath(viewer, '/shipyard-prewarehouse/pools')).toBe(true);
    expect(canAccessPath(receiver, '/shipyard-prewarehouse/pools')).toBe(true);
    expect(allPaths(MANAGER)).toContain('/shipyard-prewarehouse/pools');
    expect(canAccessPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    }, '/shipyard-prewarehouse/pools')).toBe(false);
    expect(getLandingPath({ role: 'ADMIN' })).toBe('/shipyard-inventory');
    expect(getLandingPath(MANAGER)).toBe('/shipyard-inventory');
    expect(getLandingPath(receiver)).toBeNull();
  });

  it('F150 前置仓清点复用 inbound 页键，不增加新权限也不改变默认落地', () => {
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound'],
    };
    const receiver = {
      role: 'RECEIVER',
      allowed_pages: ['dashboard', 'inbound'],
    };
    expect(canAccessPath(MANAGER, '/shipyard-prewarehouse/counting')).toBe(true);
    expect(canAccessPath(viewer, '/shipyard-prewarehouse/counting')).toBe(true);
    expect(canAccessPath(receiver, '/shipyard-prewarehouse/counting')).toBe(true);
    expect(allPaths(MANAGER)).toContain('/shipyard-prewarehouse/counting');
    expect(allPaths(viewer)).toContain('/shipyard-prewarehouse/counting');
    expect(canAccessPath({
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    }, '/shipyard-prewarehouse/counting')).toBe(false);
    expect(getLandingPath({ role: 'ADMIN' })).toBe('/shipyard-inventory');
    expect(getLandingPath(MANAGER)).toBe('/shipyard-inventory');
    expect(getLandingPath(receiver)).toBeNull();
  });

  it('R03 基础数据直达页按具体 tab 权限判断', () => {
    const binUser = { role: 'USER', allowed_pages: ['bins'] };
    expect(canAccessPath(binUser, '/data')).toBe(true);
    expect(canAccessPath(binUser, '/data/bins')).toBe(true);
    expect(canAccessPath(binUser, '/data/warehouses')).toBe(false);
    expect(canAccessPath({ role: 'ADMIN' }, '/data/warehouses')).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import {
  canAccessPath,
  getLandingPath,
  HIDDEN_PATHS,
  LANDING_ORDER,
  NAV,
  visibleNavGroups,
} from '../navigation.js';

const INBOUND_PATHS = [
  '/shipyard-prewarehouse',
  '/shipyard-prewarehouse/locations',
  '/shipyard-prewarehouse/counting',
  '/shipyard-prewarehouse/inbound-exceptions',
];
const HOME_PATH = '/shipyard-prewarehouse/home';
const OUTBOUND_PATH = '/shipyard-prewarehouse/outbound';
const DAILY_NEEDS_PATH = '/shipyard-prewarehouse/daily-needs';
const MANUFACTURERS_PATH = '/shipyard-prewarehouse/manufacturers';
const PREWAREHOUSE_PATHS = [HOME_PATH, ...INBOUND_PATHS, OUTBOUND_PATH, DAILY_NEEDS_PATH];
const RETIRED_PATHS = [
  '/shipyard-inventory',
  '/shipyard-inbound',
  '/shipyard-inbound-batches',
  '/shipyard-inbound-exceptions',
  '/shipyard-outbound',
  '/shipyard-reports',
  '/shipyard-settings',
  '/shipyard-prewarehouse/pools',
];
// F204 groups reorder the same entries for display (概览/入库/库存/出库与配送/
// 基础数据/系统); every URL and permission key is unchanged.
const ALL_NAV_PATHS = [
  HOME_PATH,
  '/shipyard-prewarehouse',
  '/shipyard-prewarehouse/counting',
  '/shipyard-prewarehouse/inbound-exceptions',
  '/shipyard-prewarehouse/locations',
  OUTBOUND_PATH,
  DAILY_NEEDS_PATH,
  '/data',
  MANUFACTURERS_PATH,
  '/users',
  '/audit-log',
];
const GROUP_LAYOUT = [
  { labelKey: 'nav.group.overview', paths: [HOME_PATH] },
  {
    labelKey: 'nav.group.inbound',
    paths: [
      '/shipyard-prewarehouse',
      '/shipyard-prewarehouse/counting',
      '/shipyard-prewarehouse/inbound-exceptions',
    ],
  },
  { labelKey: 'nav.group.inventory', paths: ['/shipyard-prewarehouse/locations'] },
  {
    labelKey: 'nav.group.outboundDelivery',
    paths: [OUTBOUND_PATH, DAILY_NEEDS_PATH],
  },
  { labelKey: 'nav.group.masterData', paths: ['/data', MANUFACTURERS_PATH] },
  { labelKey: 'nav.group.system', paths: ['/users', '/audit-log'] },
];
const INBOUND_ONLY_GROUPS = GROUP_LAYOUT.slice(0, 3);

const allPaths = (user) => visibleNavGroups(user)
  .flatMap((group) => group.items.map((item) => item.to));
const groupLayout = (user) => visibleNavGroups(user).map((group) => ({
  labelKey: group.labelKey,
  paths: group.items.map((item) => item.to),
}));

// Deliberately carries the pre-F158 grants. They must not steer landing or
// make a role without `inbound` eligible for the new pre-warehouse pages.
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

describe('F171 管理端导航与新默认落点', () => {
  it('NAV 只保留前置仓首页与六页、仓库数据、用户与审计', () => {
    expect(NAV.map((group) => group.labelKey)).toEqual([
      'nav.group.overview',
      'nav.group.inbound',
      'nav.group.inventory',
      'nav.group.outboundDelivery',
      'nav.group.masterData',
      'nav.group.system',
    ]);
    expect(allPaths({ role: 'ADMIN' })).toEqual(ALL_NAV_PATHS);
  });

  it('F204 ADMIN 六组顺序与组内条目固定：概览→入库→库存→出库与配送→基础数据→系统，URL/文案/权限键不变', () => {
    expect(NAV.map((group) => group.labelKey)).toEqual(GROUP_LAYOUT.map((group) => group.labelKey));
    expect(groupLayout({ role: 'ADMIN' })).toEqual(GROUP_LAYOUT);
    expect(allPaths({ role: 'ADMIN' })).toEqual(ALL_NAV_PATHS);

    const items = visibleNavGroups({ role: 'ADMIN' })
      .flatMap((group) => group.items);
    expect(items.map((item) => ({ to: item.to, labelKey: item.labelKey }))).toEqual([
      { to: HOME_PATH, labelKey: 'nav.shipyard-prewarehouse-home' },
      { to: '/shipyard-prewarehouse', labelKey: 'nav.shipyard-prewarehouse' },
      { to: '/shipyard-prewarehouse/counting', labelKey: 'nav.shipyard-prewarehouse-counting' },
      {
        to: '/shipyard-prewarehouse/inbound-exceptions',
        labelKey: 'nav.shipyard-prewarehouse-inbound-exceptions',
      },
      { to: '/shipyard-prewarehouse/locations', labelKey: 'nav.shipyard-prewarehouse-locations' },
      { to: OUTBOUND_PATH, labelKey: 'nav.shipyard-prewarehouse-outbound' },
      { to: DAILY_NEEDS_PATH, labelKey: 'nav.shipyard-prewarehouse-daily-needs' },
      { to: '/data', labelKey: 'nav.data' },
      {
        to: MANUFACTURERS_PATH,
        labelKey: 'nav.shipyard-prewarehouse-manufacturers',
      },
      { to: '/users', labelKey: 'nav.users' },
      { to: '/audit-log', labelKey: 'nav.audit-log' },
    ]);
    // Permission keys (the source of each entry's visibility) are unchanged.
    expect(items.map((item) => ({
      to: item.to,
      pageKey: item.pageKey ?? null,
      pageKeys: item.pageKeys ?? null,
    }))).toEqual([
      { to: HOME_PATH, pageKey: null, pageKeys: ['inbound', 'shipyard-outbound'] },
      { to: '/shipyard-prewarehouse', pageKey: 'inbound', pageKeys: null },
      { to: '/shipyard-prewarehouse/counting', pageKey: 'inbound', pageKeys: null },
      { to: '/shipyard-prewarehouse/inbound-exceptions', pageKey: 'inbound', pageKeys: null },
      { to: '/shipyard-prewarehouse/locations', pageKey: 'inbound', pageKeys: null },
      { to: OUTBOUND_PATH, pageKey: 'shipyard-outbound', pageKeys: null },
      { to: DAILY_NEEDS_PATH, pageKey: 'shipyard-outbound', pageKeys: null },
      { to: '/data', pageKey: null, pageKeys: ['warehouses', 'bins', 'zones'] },
      { to: MANUFACTURERS_PATH, pageKey: 'shipyard-settings', pageKeys: null },
      { to: '/users', pageKey: 'users', pageKeys: null },
      { to: '/audit-log', pageKey: 'audit-log', pageKeys: null },
    ]);
  });

  it('F204 默认落地优先级不变，不随分组展示顺序调整', () => {
    expect(LANDING_ORDER).toEqual([
      HOME_PATH,
      '/shipyard-prewarehouse',
      '/shipyard-prewarehouse/locations',
      '/shipyard-prewarehouse/counting',
      '/shipyard-prewarehouse/inbound-exceptions',
      OUTBOUND_PATH,
      DAILY_NEEDS_PATH,
      MANUFACTURERS_PATH,
      '/data',
      '/users',
      '/audit-log',
    ]);
    expect(getLandingPath({ role: 'ADMIN' })).toBe(HOME_PATH);
    expect(getLandingPath(MANAGER)).toBe(HOME_PATH);
    expect(getLandingPath({ role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] }))
      .toBe(HOME_PATH);
    expect(getLandingPath({ role: 'RECEIVER', allowed_pages: ['inbound'] })).toBe(HOME_PATH);
  });

  it('F204 按原权限整组显隐且无空组：仅 inbound / 仅 shipyard-outbound / 组合 / 无权限 / VIEWER / RECEIVER', () => {
    const inboundOnly = { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] };
    expect(groupLayout(inboundOnly)).toEqual(INBOUND_ONLY_GROUPS);
    expect(groupLayout({ role: 'USER', allowed_pages: ['inbound'] })).toEqual(INBOUND_ONLY_GROUPS);

    const outboundOnly = { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] };
    expect(groupLayout(outboundOnly)).toEqual([
      { labelKey: 'nav.group.overview', paths: [HOME_PATH] },
      {
        labelKey: 'nav.group.outboundDelivery',
        paths: [OUTBOUND_PATH, DAILY_NEEDS_PATH],
      },
    ]);

    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound', 'audit-log'],
    };
    const viewerGroups = [
      ...INBOUND_ONLY_GROUPS.slice(0, 2),
      GROUP_LAYOUT[2],
      GROUP_LAYOUT[3],
      { labelKey: 'nav.group.system', paths: ['/audit-log'] },
    ];
    expect(groupLayout(viewer)).toEqual(viewerGroups);
    expect(groupLayout(MANAGER)).toEqual([
      ...viewerGroups.slice(0, -1),
      { labelKey: 'nav.group.masterData', paths: [MANUFACTURERS_PATH] },
      viewerGroups[viewerGroups.length - 1],
    ]);

    expect(groupLayout({ role: 'USER', allowed_pages: ['dashboard', 'inventory'] })).toEqual([]);
    expect(visibleNavGroups({ role: 'USER', allowed_pages: ['dashboard', 'inventory'] }))
      .toEqual([]);

    expect(groupLayout({ role: 'USER', allowed_pages: ['bins'] }))
      .toEqual([{ labelKey: 'nav.group.masterData', paths: ['/data'] }]);
    expect(groupLayout({ role: 'USER', allowed_pages: ['warehouses', 'zones'] }))
      .toEqual([{ labelKey: 'nav.group.masterData', paths: ['/data'] }]);
    expect(groupLayout({ role: 'USER', allowed_pages: ['users'] }))
      .toEqual([{ labelKey: 'nav.group.system', paths: ['/users'] }]);
    expect(groupLayout({ role: 'USER', allowed_pages: ['audit-log'] }))
      .toEqual([{ labelKey: 'nav.group.system', paths: ['/audit-log'] }]);
    expect(groupLayout({ role: 'USER', allowed_pages: ['users', 'audit-log'] }))
      .toEqual([{ labelKey: 'nav.group.system', paths: ['/users', '/audit-log'] }]);

    for (const user of [
      { role: 'ADMIN' },
      MANAGER,
      viewer,
      inboundOnly,
      outboundOnly,
      { role: 'USER', allowed_pages: ['bins'] },
      { role: 'USER', allowed_pages: ['users', 'audit-log'] },
      { role: 'USER', allowed_pages: ['dashboard', 'inventory'] },
    ]) {
      for (const group of visibleNavGroups(user)) {
        expect(group.items.length, group.labelKey).toBeGreaterThan(0);
      }
    }
  });

  it('F204 每个 URL 的 canAccessPath 与可见条目一致，各角色 landing 不回归', () => {
    for (const path of ALL_NAV_PATHS) {
      expect(canAccessPath({ role: 'ADMIN' }, path), path).toBe(true);
    }
    const outboundOnly = { role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] };
    for (const path of ALL_NAV_PATHS) {
      expect(canAccessPath(outboundOnly, path), path)
        .toBe([HOME_PATH, OUTBOUND_PATH, DAILY_NEEDS_PATH].includes(path));
    }
    const inboundOnly = { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] };
    for (const path of ALL_NAV_PATHS) {
      expect(canAccessPath(inboundOnly, path), path)
        .toBe([HOME_PATH, ...INBOUND_PATHS].includes(path));
    }
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['inbound', 'shipyard-outbound', 'audit-log'],
    };
    for (const path of ALL_NAV_PATHS) {
      expect(canAccessPath(viewer, path), path).toBe([
        HOME_PATH,
        ...INBOUND_PATHS,
        OUTBOUND_PATH,
        DAILY_NEEDS_PATH,
        '/audit-log',
      ].includes(path));
    }
    for (const user of [
      { role: 'ADMIN' },
      MANAGER,
      viewer,
      outboundOnly,
      inboundOnly,
      { role: 'USER', allowed_pages: ['bins'] },
    ]) {
      for (const group of visibleNavGroups(user)) {
        for (const item of group.items) {
          expect(canAccessPath(user, item.to), `${user.role}:${item.to}`).toBe(true);
        }
      }
    }
    expect(getLandingPath(viewer)).toBe(HOME_PATH);
    expect(getLandingPath({ role: 'USER', allowed_pages: ['users', 'audit-log'] }))
      .toBe('/users');
    expect(getLandingPath({ role: 'USER', allowed_pages: ['audit-log'] })).toBe('/audit-log');
    expect(getLandingPath({ role: 'USER', allowed_pages: ['bins'] })).toBe('/data/bins');
    expect(getLandingPath({ role: 'USER', allowed_pages: ['dashboard'] })).toBeNull();
  });

  it('旧票货六页、旧设置与旧 pools 均加入隐藏路径，不再是导航入口', () => {
    for (const path of RETIRED_PATHS) {
      expect(HIDDEN_PATHS, path).toContain(path);
      expect(allPaths({ role: 'ADMIN' }), path).not.toContain(path);
      expect(allPaths(MANAGER), path).not.toContain(path);
    }
  });

  it('ADMIN 与仍保留旧权限键的主管都默认落到前置仓首页', () => {
    expect(getLandingPath({ role: 'ADMIN' })).toBe(HOME_PATH);
    expect(getLandingPath(MANAGER)).toBe(HOME_PATH);
    expect(allPaths(MANAGER)).not.toContain('/users');
    expect(allPaths(MANAGER)).not.toContain('/data');
  });

  it('入库四页仍归 inbound；前置仓出库只由 shipyard-outbound 授权', () => {
    const receiver = { role: 'RECEIVER', allowed_pages: ['dashboard', 'inbound'] };
    const viewer = {
      role: 'VIEWER',
      allowed_pages: ['dashboard', 'inventory', 'inbound', 'shipyard-outbound', 'audit-log'],
    };
    for (const path of INBOUND_PATHS) {
      expect(allPaths(receiver)).toContain(path);
      expect(canAccessPath(receiver, path)).toBe(true);
      expect(allPaths(viewer)).toContain(path);
      expect(canAccessPath(viewer, path)).toBe(true);
      expect(canAccessPath(MANAGER, path)).toBe(true);
    }
    expect(allPaths(receiver)).not.toContain(OUTBOUND_PATH);
    expect(canAccessPath(receiver, OUTBOUND_PATH)).toBe(false);
    for (const user of [viewer, MANAGER]) {
      expect(allPaths(user)).toContain(OUTBOUND_PATH);
      expect(canAccessPath(user, OUTBOUND_PATH)).toBe(true);
    }
    expect(allPaths(receiver)).toContain(HOME_PATH);
    expect(getLandingPath(receiver)).toBe(HOME_PATH);
    expect(getLandingPath(viewer)).toBe(HOME_PATH);
    expect(allPaths(viewer)).toContain('/audit-log');
    expect(allPaths(viewer)).not.toContain('/users');
    expect(allPaths(viewer)).not.toContain('/data');
  });

  it('OUTBOUND 只凭 shipyard-outbound 进入前置仓出库与日需表，不被带进入库四页', () => {
    const outbound = {
      role: 'OUTBOUND',
      allowed_pages: ['dashboard', 'inventory', 'shipyard-outbound'],
    };
    expect(getLandingPath(outbound)).toBe(HOME_PATH);
    expect(allPaths(outbound)).toEqual([HOME_PATH, OUTBOUND_PATH, DAILY_NEEDS_PATH]);
    for (const path of INBOUND_PATHS) {
      expect(canAccessPath(outbound, path)).toBe(false);
    }
    expect(canAccessPath(outbound, OUTBOUND_PATH)).toBe(true);
    expect(canAccessPath(outbound, DAILY_NEEDS_PATH)).toBe(true);

    // F222: shipyard-settings alone now selects the manufacturer page (the
    // only live route under that page key). Keys with no live route still
    // select nothing and DefaultLanding renders the explicit no-pages copy.
    expect(getLandingPath({ role: 'USER', allowed_pages: ['dashboard', 'inventory'] })).toBeNull();
    for (const allowed_pages of [
      ['shipyard-settings'],
      ['shipyard-settings', 'inventory', 'dashboard'],
    ]) {
      expect(getLandingPath({ role: 'USER', allowed_pages })).toBe(MANUFACTURERS_PATH);
    }
    expect(getLandingPath({ role: 'USER', allowed_pages: ['inbound'] }))
      .toBe(HOME_PATH);
  });

  it('按新任务书顺序：前置仓首页、到货、在库、清点、入库异常、出库、日需表、仓库、用户、审计', () => {
    const base = { role: 'USER' };
    expect(getLandingPath({
      ...base,
      allowed_pages: ['audit-log', 'inbound', 'users', 'shipyard-outbound'],
    }))
      .toBe(HOME_PATH);
    expect(getLandingPath({
      ...base,
      allowed_pages: ['audit-log', 'users', 'shipyard-outbound'],
    })).toBe(HOME_PATH);
    for (const path of INBOUND_PATHS) {
      expect(canAccessPath({ ...base, allowed_pages: ['shipyard-outbound'] }, path)).toBe(false);
    }
    expect(getLandingPath({ ...base, allowed_pages: ['audit-log', 'users'] }))
      .toBe('/users');
    expect(getLandingPath({ ...base, allowed_pages: ['audit-log'] }))
      .toBe('/audit-log');
    expect(getLandingPath({ ...base, allowed_pages: ['audit-log', 'users', 'bins'] }))
      .toBe('/data/bins');
    expect(getLandingPath({ ...base, allowed_pages: ['bins'] })).toBe('/data/bins');
    expect(getLandingPath({ ...base, allowed_pages: ['zones'] })).toBe('/data/zones');
    expect(getLandingPath({ ...base, allowed_pages: ['warehouses', 'bins'] }))
      .toBe('/data/warehouses');
  });

  it('F192 首页对 ADMIN 与任一前置仓页面授权可进，不借旧权限放行', () => {
    expect(canAccessPath({ role: 'ADMIN' }, HOME_PATH)).toBe(true);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inbound'] }, HOME_PATH)).toBe(true);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['shipyard-outbound'] }, HOME_PATH)).toBe(true);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inventory'] }, HOME_PATH)).toBe(false);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['audit-log', 'bins'] }, HOME_PATH))
      .toBe(false);
    expect(getLandingPath({ role: 'USER', allowed_pages: ['inbound'] })).toBe(HOME_PATH);
    expect(getLandingPath({ role: 'USER', allowed_pages: ['shipyard-outbound'] })).toBe(HOME_PATH);
    // Existing arrivals page remains directly reachable with the home entry present.
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inbound'] }, '/shipyard-prewarehouse')).toBe(true);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['shipyard-outbound'] }, '/shipyard-prewarehouse')).toBe(false);
  });

  it('F195 日需表沿用 shipyard-outbound 页面权限，不靠 inbound 或旧键放行，默认落地不变', () => {
    expect(canAccessPath({ role: 'ADMIN' }, DAILY_NEEDS_PATH)).toBe(true);
    expect(canAccessPath({ role: 'SHIPYARD_MANAGER', allowed_pages: ['shipyard-outbound'] }, DAILY_NEEDS_PATH)).toBe(true);
    expect(canAccessPath({ role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] }, DAILY_NEEDS_PATH)).toBe(true);
    expect(canAccessPath({ role: 'VIEWER', allowed_pages: ['shipyard-outbound'] }, DAILY_NEEDS_PATH)).toBe(true);
    expect(canAccessPath({ role: 'RECEIVER', allowed_pages: ['inbound'] }, DAILY_NEEDS_PATH)).toBe(false);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['inventory', 'dashboard'] }, DAILY_NEEDS_PATH))
      .toBe(false);
    expect(canAccessPath({ role: 'USER', allowed_pages: ['shipyard-outbound'] }, DAILY_NEEDS_PATH)).toBe(true);
    expect(getLandingPath({ role: 'OUTBOUND', allowed_pages: ['shipyard-outbound'] })).toBe(HOME_PATH);
    expect(allPaths({ role: 'ADMIN' })).toContain(DAILY_NEEDS_PATH);
    expect(allPaths({ role: 'RECEIVER', allowed_pages: ['inbound'] })).not.toContain(DAILY_NEEDS_PATH);
  });

  it('其他既有隐藏路径与基础数据直达权限保持原口径', () => {
    for (const path of ['/dashboard', '/settings', '/shipyard-acceptance', '/shipyard-workbench']) {
      expect(HIDDEN_PATHS).toContain(path);
      expect(allPaths({ role: 'ADMIN' })).not.toContain(path);
    }
    expect(canAccessPath({ role: 'ADMIN' }, '/users')).toBe(true);
    expect(canAccessPath(MANAGER, '/users')).toBe(false);
    expect(canAccessPath(MANAGER, '/data')).toBe(false);
    expect(canAccessPath(MANAGER, '/audit-log')).toBe(true);

    const binUser = { role: 'USER', allowed_pages: ['bins'] };
    expect(canAccessPath(binUser, '/data')).toBe(true);
    expect(canAccessPath(binUser, '/data/bins')).toBe(true);
    expect(canAccessPath(binUser, '/data/warehouses')).toBe(false);
    expect(canAccessPath({ role: 'ADMIN' }, '/data/warehouses')).toBe(true);
  });

  it('F222 厂家档案按 shipyard-settings 进入基础数据组；写角色门控不改变导航可见性', () => {
    expect(visibleNavGroups({ role: 'ADMIN' })
      .find((group) => group.labelKey === 'nav.group.masterData')
      .items.map((item) => item.to)).toEqual(['/data', MANUFACTURERS_PATH]);
    const manager = { role: 'SHIPYARD_MANAGER', allowed_pages: ['shipyard-settings'] };
    expect(groupLayout(manager)).toEqual([
      { labelKey: 'nav.group.masterData', paths: [MANUFACTURERS_PATH] },
    ]);
    expect(canAccessPath(manager, MANUFACTURERS_PATH)).toBe(true);
    expect(getLandingPath(manager)).toBe(MANUFACTURERS_PATH);

    for (const role of ['VIEWER', 'RECEIVER', 'OUTBOUND', 'USER']) {
      const reader = { role, allowed_pages: ['shipyard-settings'] };
      expect(visibleNavGroups(reader)
        .flatMap((group) => group.items.map((item) => item.to))).toEqual([MANUFACTURERS_PATH]);
      expect(canAccessPath(reader, MANUFACTURERS_PATH)).toBe(true);
    }
    for (const role of ['VIEWER', 'RECEIVER', 'OUTBOUND', 'USER']) {
      const other = { role, allowed_pages: ['inbound', 'shipyard-outbound'] };
      expect(canAccessPath(other, MANUFACTURERS_PATH)).toBe(false);
      expect(allPaths(other)).not.toContain(MANUFACTURERS_PATH);
    }
  });
});

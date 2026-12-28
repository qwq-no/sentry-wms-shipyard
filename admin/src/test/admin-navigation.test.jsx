import { describe, expect, it } from 'vitest';
import {
  canAccessPath,
  getLandingPath,
  HIDDEN_PATHS,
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
const ALL_NAV_PATHS = [...PREWAREHOUSE_PATHS, '/data', '/users', '/audit-log'];

const allPaths = (user) => visibleNavGroups(user)
  .flatMap((group) => group.items.map((item) => item.to));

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
      'nav.group.inbound',
      'nav.group.warehouse',
      'nav.group.system',
    ]);
    expect(allPaths({ role: 'ADMIN' })).toEqual(ALL_NAV_PATHS);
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

    // Retired keys alone (or with unrelated hidden-WMS keys) no longer select
    // a blank deleted route. DefaultLanding renders the explicit no-pages copy.
    for (const allowed_pages of [
      ['dashboard', 'inventory'],
      ['shipyard-settings'],
      ['shipyard-settings', 'inventory', 'dashboard'],
    ]) {
      expect(getLandingPath({ role: 'USER', allowed_pages })).toBeNull();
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
});

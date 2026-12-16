import { describe, expect, it } from 'vitest';
import {
  getLandingPath,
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
      '/shipyard-acceptance',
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

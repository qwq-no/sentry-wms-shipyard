/**
 * Language-pack drift guard (batch 04-F).
 *
 * The en / zh-CN packs must stay in lockstep: identical leaf-key sets,
 * no empty values, and no duplicated key inside the same JSON object.
 * Also checks that a key present only in en falls back to English when
 * the active locale is zh-CN.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import i18n from '../i18n/index.js';
import en from '../i18n/en.json';
import zh from '../i18n/zh-CN.json';

function leaves(obj, prefix = '') {
  const out = [];
  for (const [key, value] of Object.entries(obj)) {
    const path = `${prefix}${key}`;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out.push(...leaves(value, `${path}.`));
    } else {
      out.push([path, value]);
    }
  }
  return out;
}

/**
 * Walk the raw JSON text and collect duplicate keys per object path.
 * JSON.parse silently keeps the last duplicate, so it cannot detect this.
 */
function duplicateKeys(raw) {
  const dups = [];
  let i = 0;

  const skipWs = () => { while (i < raw.length && /\s/.test(raw[i])) i += 1; };

  function parseString() {
    const start = i;
    i += 1;
    while (i < raw.length) {
      if (raw[i] === '\\') { i += 2; } else if (raw[i] === '"') { i += 1; break; } else { i += 1; }
    }
    return JSON.parse(raw.slice(start, i));
  }

  function parseValue(path) {
    skipWs();
    if (raw[i] === '{') { parseObject(path); return; }
    if (raw[i] === '[') { parseArray(path); return; }
    if (raw[i] === '"') { parseString(); return; }
    while (i < raw.length && !/[,\]}]/.test(raw[i])) i += 1;
  }

  function parseObject(path) {
    i += 1;
    const seen = new Set();
    skipWs();
    while (i < raw.length && raw[i] !== '}') {
      skipWs();
      const key = parseString();
      if (seen.has(key)) dups.push(`${path}${key}`);
      seen.add(key);
      skipWs();
      i += 1; // ':'
      parseValue(`${path}${key}.`);
      skipWs();
      if (raw[i] === ',') i += 1;
    }
    i += 1;
  }

  function parseArray(path) {
    i += 1;
    skipWs();
    while (i < raw.length && raw[i] !== ']') {
      parseValue(path);
      skipWs();
      if (raw[i] === ',') i += 1;
    }
    i += 1;
  }

  parseValue('');
  return dups;
}

const read = (name) => readFileSync(path.resolve(process.cwd(), 'src/i18n', name), 'utf8');

const enLeaves = leaves(en);
const zhLeaves = leaves(zh);

describe('language pack parity', () => {
  it('en and zh-CN expose the same leaf keys', () => {
    const enKeys = enLeaves.map(([k]) => k).sort();
    const zhKeys = zhLeaves.map(([k]) => k).sort();
    expect(enKeys.filter((k) => !zhKeys.includes(k))).toEqual([]);
    expect(zhKeys.filter((k) => !enKeys.includes(k))).toEqual([]);
    expect(zhKeys).toEqual(enKeys);
  });

  it('has no empty or whitespace-only values', () => {
    for (const [, value] of [...enLeaves, ...zhLeaves]) {
      expect(typeof value).toBe('string');
      expect(value.trim()).not.toBe('');
    }
  });

  it('has no duplicated key inside the same object', () => {
    expect(duplicateKeys(read('en.json'))).toEqual([]);
    expect(duplicateKeys(read('zh-CN.json'))).toEqual([]);
  });

  it('falls back to en when zh-CN is missing a key', () => {
    i18n.addResource('en', 'translation', 'dashboard.fallbackProbe', 'EN probe');
    expect(i18n.t('dashboard.fallbackProbe', { lng: 'zh-CN' })).toBe('EN probe');
    delete i18n.store.data.en.translation['dashboard.fallbackProbe'];
  });
});

describe('B84 zh-CN 用户文案清理', () => {
  it('导航与业务文案使用面向用户的新名称', () => {
    const expected = {
      'nav.group.floor': '库存作业',
      'users.groups.floor': '库存作业',
      'users.fieldModuleAccess': '库存作业模块权限',
      'nav.fraud': '风险订单',
      'users.pages.fraud': '风险订单',
      'fraud.title': '风险订单审核',
      'settings.fraud.title': '风险订单审核',
      'fallback.fraud': '无法加载风险订单队列。',
      'settings.fraud.autoFlagNote': '风险订单队列的一个内置启发式规则：启用后，入站订单的账单地址与收货地址（街道 / 城市 / 州 / 邮编，两侧均有填写）不一致时，会被标记为风险订单并暂不参与拣货，直到客服清除。默认关闭。无论此设置如何，客服随时可以手动标记或清除订单。',
      'nav.shipyard-settings': '船号与区域配置',
      'shipyardSettings.page.title': '船号与区域配置',
      'users.pages.shipyard-settings': '船号与区域配置',
      'fallback.shipyardSettings': '无法加载船号与区域配置。',
      'shipyardInventory.count.emptyZones': '当前仓库暂无可盘区域 → 先去「船号与区域配置」配置区域定置。',
      'dashboard.tabs.shippingHealth': '渠道发货情况',
      'settings.marketplace.title': '渠道发货情况',
      'dashboard.shipping.empty': '尚未配置市场渠道。请在“设置 > 渠道发货情况”下按渠道添加，配置后这里会显示各渠道发货情况。',
      'settings.marketplace.noteBefore': '仪表盘 > 渠道发货情况视图中显示的渠道。来源会与每个销售订单的 ',
      'nav.pos-activity': '收银销售',
      'pos.title': '收银销售',
      'fallback.posActivity': '无法加载收银销售。',
      'settings.pos.showActivity': '显示收银销售仪表盘',
      'settings.pos.showActivityNote': '在出库导航中新增「收银销售」标签页，展示收银订单与每日 KPI。默认关闭；使用收银场景的部署可启用。',
      'shipyardInventory.statusOptions.EXPECTED': '待到货',
      'shipyardInventory.statusOptions.PARTIAL': '部分到货',
      'shipyardInventory.statusOptions.IN_STOCK': '在库',
      'shipyardInventory.statusOptions.ALLOCATED': '已分配',
      'shipyardInventory.statusOptions.OUTBOUND': '已出库',
      'shipyardInventory.statusOptions.CANCELLED': '已取消',
      'shipyardInventory.statusOptions.EXCEPTION': '待处置',
      'shipyardReports.sections.aging': '未关闭差异单',
      'shipyardInventory.batchMove.action': '批量改派库位',
      'shipyardInventory.batchMove.title': '批量改派库位（{{count}} 票）',
      'shipyardInventory.batchMove.note': '逐票提交改派库位，每票独立成功或失败；完成后刷新票货列表。',
      'shipyardInventory.batchMove.candidatesTitle': '本次改派库位（{{count}} 票）',
      'shipyardInventory.batchMove.noSelection': '请先勾选要改派库位的票货 → 在列表左侧勾选后再试。',
      'shipyardInventory.batchMove.reasonLabel': '改派库位原因',
      'shipyardInventory.batchMove.reasonPlaceholder': '请填写改派库位原因（必填，最多 500 字）',
      'shipyardInventory.batchMove.submit': '确认批量改派库位',
      'shipyardInventory.batchMove.resultAllOk': '批量改派库位完成：成功 {{count}} 票。',
      'shipyardInventory.batchMove.resultPartial': '批量改派库位完成：成功 {{ok}} 票，失败 {{failed}} 票。',
      'shipyardInventory.batchMove.errors.reasonRequired': '请填写改派库位原因 → 补全后再提交。',
      'shipyardInventory.batchMove.errors.reasonTooLong': '改派库位原因不能超过 500 个字符 → 删减后重试。',
      'shipyardInventory.batchMove.errors.notAllowed': '当前状态不允许改派库位 → 刷新后确认票货状态。',
      'shipyardInventory.batchMove.errors.forbidden': '当前账号没有改派库位权限 → 联系管理员开通权限。',
      'shipyardInventory.batchMove.errors.generic': '改派库位失败 → 稍后重试。',
      'shipyardInventory.count.approveConfirm': '确认后将按账面差异写入库存调整流水并覆盖库存，操作不可撤销。',
      'shipyardOutbound.reverse.restock.note': '确认后该票货数量加回库存并记一条重新入库流水，票货回到在库状态。',
      'shipyardOutbound.errors.fileType': '只接受船厂下发的 .xlsx 正式出库清单 → 请重新导出后上传。',
      'receiving.lines.receivingDisabled': '采购订单状态为 {{status}}；只有待收货或部分收货的采购订单才能收货。',
      'receiving.unreceive.note': '库存将优先从该收货的原始库位扣减；若商品已完成上架，则从存放该商品的其他库位扣减。采购订单行的计数器与采购订单状态会同步更新，并通知已订阅入库事件的下游系统冲减入库数量。',
      'backorders.columns.parentSo': '原销售单号',
      'backorders.cancel.bodyMiddle': '将标记为已取消。原销售单（',
      'backorders.cancel.bodySuffix': '）不受影响。已订阅取消事件的集成和 Teams 频道会收到通知。',
      'picking.filters.hidePrintedTitle': '隐藏已生成拣货单的订单',
      'salesOrderModal.revert.sideEffects': '影响',
      'salesOrderModal.headerLocked': '销售单处于 {{status}} 状态时无法编辑表头。如需在确认后更正，请让管理员授予销售订单完全编辑权限。',
      'salesOrderModal.edit.sourceSystemTitle.locked': '重新指定需要管理员或销售订单完全编辑权限',
      'salesOrderModal.partialFulfill.intro': '请输入每行无法发货的单位数量。缺货数量会转移到新的缺货补发单（{{number}}-BO，状态为「等待库存」），原销售单继续履约剩余数量。数量减至零的明细行会被删除；低于已拣数量的行不可编辑。',
      'users.adminBypass': '管理员角色不受页面权限限制，可访问全部后台页面。',
      'integrations.empty.body': '尚未安装任何渠道连接器。如需接入 ERP 或电商平台，请联系系统管理员启用，详见<2>连接器框架指南</2>。',
      'dashboard.pickup.editDisabled': '编辑已拣货订单需要管理员或销售订单完全编辑权限',
      'dashboard.pickup.cannotPickup': '无法将 {{number}} 标记为已取货。这需要管理员角色或账号上的销售订单完全编辑权限。',
      'dashboard.pickup.notAllowedPickup': '不允许：标记 {{number}} 已取货需要管理员或销售订单完全编辑权限。',
      'dashboard.pickup.noAccess': '您没有销售订单的访问权限。请联系管理员授予销售订单页面权限，并加上销售订单完全编辑权限以完成自提。',
      'dashboard.pickup.editNotAllowedStatus': '该订单当前为 {{status}}；编辑它需要管理员或销售订单完全编辑权限。',
      'dashboard.pickup.editNotAllowed': '不允许：编辑已拣货订单需要管理员或销售订单完全编辑权限。',
    };
    const zhMap = new Map(zhLeaves);
    for (const [key, value] of Object.entries(expected)) {
      expect(zhMap.get(key), key).toBe(value);
    }
    expect(zh.nav.group.floor).not.toContain('现场');
    expect(zh.nav.fraud).not.toContain('反欺诈');
  });
});

describe('B86 无可用管理端页面提示', () => {
  it('中英文案同步且中文与任务书一致', () => {
    expect(zh.nav.noAvailablePages).toBe(
      '当前账号没有可用的管理端页面，请使用小程序作业。',
    );
    expect(en.nav.noAvailablePages).toBe(
      'This account has no available admin pages. Please use the mini program to work.',
    );
  });
});

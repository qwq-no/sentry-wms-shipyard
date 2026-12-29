'use strict';

// M225 read-only verification for the F223 demo batch left in DEMO-QD.
// This script never logs in, never backs up/restores the database and never
// issues a write API. It connects to the existing simulator session, opens the
// miniprogram pages and compares read-only API snapshots before and after.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Harness } = require('./lib/harness');
const { ApiClient } = require('./lib/api');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BATCH_FILE = process.env.F225_BATCH_FILE
  || path.join(REPO_ROOT, '.run', 'e2e-full-chain', 'batch.json');
const EVIDENCE_DIR = path.join(REPO_ROOT, 'docs', 'evidence', '225');
const PRE = '/shipyard/prewarehouse';
const WAREHOUSE_ID = 3;
const TODO_STATUSES = ['NOT_LOADED', 'LOADED', 'SHIPPED', 'HANDED_OVER'];
const LOGISTICS_PAGE = 'pages/prewarehouse-outbound-logistics/index';

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

function hashJson(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

async function waitForData(harness, predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const page = await harness.currentPage();
      const data = await page.data();
      if (predicate(data)) return data;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`等待页面状态超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

async function relaunch(harness, url) {
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const current = await harness.mini.currentPage();
      if (!current || !current.path) {
        lastError = new Error('模拟器当前页路由暂不可用');
      } else {
        await harness.mini.reLaunch(url);
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw lastError || new Error(`无法重定向到 ${url}`);
}

async function main() {
  const batch = JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
  const orders = batch.orders;
  assert.ok(orders && orders.a && orders.b && orders.m, 'batch 缺少 A/B/M 订单');
  const harness = new Harness({
    evidenceDir: EVIDENCE_DIR,
    logFile: path.join(EVIDENCE_DIR, '225-mini-run.jsonl'),
  });
  const api = new ApiClient();
  const result = {
    started_at: new Date().toISOString(),
    warehouse_id: WAREHOUSE_ID,
    batch_tag: batch.tag,
    orders: Object.fromEntries(Object.entries(orders).map(([key, order]) => [key, {
      order_id: order.order_id,
      source_document_no: order.source_document_no,
    }])),
    screenshots: [],
    checks: [],
  };
  const pass = (name, detail = '') => {
    harness.log('case', { label: name, status: 'PASSED', detail });
    result.checks.push({ name, status: 'PASSED', detail });
  };
  const snapshotOrder = async (key) => api.get(
    `${PRE}/outbound-orders/${orders[key].order_id}`,
  );
  const verifyOrderSnapshot = (key, snapshot) => {
    if (key === 'b') {
      assert.equal(snapshot.withdrawn, true, 'B API withdrawn=true');
      assert.ok(snapshot.withdrawal, 'B API 应保留 withdrawal 撤回头/明细');
      assert.equal(snapshot.logistics_status, 'NOT_LOADED', 'B 撤回后物流状态');
    } else {
      assert.equal(snapshot.withdrawn, false, `${key} API withdrawn=false`);
      assert.equal(snapshot.logistics_status, 'SIGNED', `${key} 应为已签收`);
      assert.ok(snapshot.signoff, `${key} 应有 live 签收`);
    }
  };

  try {
    await harness.connect();
    const session = await harness.mini.callWxMethod('getStorageSync', 'shipyard_session');
    assert.ok(session && session.token, '现有模拟器需已登录（本脚本不登录、不写库）');
    assert.equal(session.warehouseId, WAREHOUSE_ID, '当前会话仓库应为 DEMO-QD');
    api.token = session.token;
    api.user = session.user;

    const before = {
      a: await snapshotOrder('a'),
      b: await snapshotOrder('b'),
      m: await snapshotOrder('m'),
    };
    for (const key of ['a', 'b', 'm']) verifyOrderSnapshot(key, before[key]);
    pass('API 只读前置：B withdrawn=true，A/M 已签收且未撤回');

    const logisticsList = async () => {
      await relaunch(harness, `/${LOGISTICS_PAGE}`);
      await harness.waitForPage(LOGISTICS_PAGE);
      return waitForData(
        harness,
        (data) => data.canUse && !data.listLoading
          && Array.isArray(data.orders)
          && data.orders.some((order) => order.order_id === orders.a.order_id)
          && data.orders.some((order) => order.order_id === orders.b.order_id)
          && data.orders.some((order) => order.order_id === orders.m.order_id),
        '物流列表加载 A/B/M 完整集合',
      );
    };

    const openFromList = async (key) => {
      const page = await harness.currentPage();
      const card = await harness.findText('.order-card', orders[key].source_document_no);
      const cardText = String(await card.text() || '');
      await harness.tapElement(card);
      const data = await waitForData(
        harness,
        (state) => !state.detailLoading && state.detail
          && String(state.detail.order_id) === String(orders[key].order_id),
        `${key} 物流详情加载`,
      );
      return { page: await harness.currentPage(), cardText, data };
    };

    const listData = await logisticsList();
    const listB = listData.orders.find((order) => order.order_id === orders.b.order_id);
    assert.equal(listB.withdrawn, true, '物流列表 B 应带 withdrawn=true');
    pass('物流列表全部加载：B 行带 withdrawn=true');
    await harness.screenshot('225-mini-logistics-list');
    result.screenshots.push('screenshots/225-mini-logistics-list.png');

    const openedB = await openFromList('b');
    assert.ok(openedB.cardText.includes('已撤回入库'), 'B 物流列表卡应显示已撤回入库');
    const b = openedB.data;
    assert.equal(b.detail.withdrawn, true, 'B 详情 withdrawn=true');
    assert.equal(b.canWriteActions, false, 'B 详情 canWriteActions 恒 false');
    for (const flag of [
      'canConfirmLoading', 'canConfirmShipment', 'canVoidLoading',
      'canRegisterHandover', 'canVoidShipment', 'canRegisterSignoff',
      'canVoidHandover', 'canVoidSignoff',
    ]) {
      assert.equal(b[flag], false, `B 详情 ${flag} 应为 false`);
    }
    assert.equal(b.formOpen, false, 'B 详情不应打开任何表单');
    assert.equal(b.detail.withdraw_reason_text, before.b.withdraw_reason, 'B 撤回原因展示');
    assert.equal(b.detail.withdrawn_by_text, before.b.withdrawn_by, 'B 撤回操作人展示');
    assert.equal(b.detail.logistics_sections.length, 3, 'B 历史分区仍展示');
    assert.equal(b.detail.loading_history.length, before.b.loading_history.length, 'B 装车历史仍展示');
    assert.equal(b.detail.shipment_history.length, before.b.shipment_history.length, 'B 发运历史仍展示');
    assert.equal(b.detail.handover_history.length, before.b.handover_history.length, 'B 交接历史仍展示');
    assert.equal(b.detail.signoff_history.length, before.b.signoff_history.length, 'B 签收历史仍展示');
    assert.equal(b.detail.confirmations.length, before.b.confirmations.length, 'B 确认记录仍展示');
    const bPage = openedB.page;
    const bActionButtons = await bPage.$$('.action-card button');
    assert.equal(bActionButtons.length, 0, 'B 详情无任何物流写按钮');
    assert.equal((await bPage.$$('.form-card')).length, 0, 'B 详情无任何表单');
    assert.equal((await bPage.$$('.withdrawn-notice')).length, 1, 'B 详情显示已撤回入库提示');
    const bNotice = String(await (await bPage.$('.withdrawn-notice')).text() || '');
    assert.ok(bNotice.includes('已撤回入库'), 'B 详情已撤回入库提示文案');
    const bChips = await bPage.$$('.withdrawn-chip');
    assert.ok(bChips.length >= 1, 'B 详情显示已撤回入库标识');
    await harness.screenshot('225-mini-B-withdrawn-readonly');
    result.screenshots.push('screenshots/225-mini-B-withdrawn-readonly.png');
    pass('B 详情：已撤回入库标识/提示、无任何物流写按钮或表单、历史只读保留');

    const checkSigned = async (key) => {
      const list = await logisticsList();
      const row = list.orders.find((order) => order.order_id === orders[key].order_id);
      assert.equal(row.withdrawn, false, `${key} 列表 not withdrawn`);
      const opened = await openFromList(key);
      assert.equal(opened.cardText.includes('已撤回入库'), false, `${key} 列表卡无撤回标识`);
      const data = opened.data;
      assert.equal(data.detail.withdrawn, false, `${key} 详情 not withdrawn`);
      assert.equal(data.detail.logistics_status, 'SIGNED', `${key} 详情 SIGNED`);
      assert.equal(data.canVoidSignoff, false, `${key} 无撤销签收 flag`);
      for (const flag of [
        'canConfirmLoading', 'canConfirmShipment', 'canVoidLoading',
        'canRegisterHandover', 'canVoidShipment', 'canRegisterSignoff',
        'canVoidHandover', 'canVoidSignoff',
      ]) {
        assert.equal(data[flag], false, `${key} ${flag} 应为 false`);
      }
      assert.equal(data.formOpen, false, `${key} 不应打开表单`);
      const page = opened.page;
      assert.equal((await page.$$('.action-card button')).length, 0, `${key} 无写按钮`);
      assert.equal((await page.$$('.form-card')).length, 0, `${key} 无表单`);
      assert.equal((await page.$$('.withdrawn-notice')).length, 0, `${key} 不显示撤回提示`);
      await harness.screenshot(key === 'a' ? '225-mini-A-signed-readonly' : '225-mini-M-signed-readonly');
      result.screenshots.push(key === 'a'
        ? 'screenshots/225-mini-A-signed-readonly.png'
        : 'screenshots/225-mini-M-signed-readonly.png');
      pass(`${key.toUpperCase()} 签收单：封口只读、无签收撤销/其他写入口`);
    };
    await checkSigned('a');
    await checkSigned('m');

    // Read-only check of home outbound todo counts: withdrawn orders must not
    // inflate any of the four pending buckets.
    const completed = [];
    let offset = 0;
    let total = 0;
    for (let pageNo = 0; pageNo < 100; pageNo += 1) {
      const payload = await api.get(
        `${PRE}/outbound-orders?warehouse_id=${WAREHOUSE_ID}&status=COMPLETED&limit=200&offset=${offset}`,
      );
      total = Number(payload.total);
      assert.ok(Array.isArray(payload.orders), '出库列表响应 orders 数组');
      completed.push(...payload.orders);
      offset += payload.orders.length;
      if (!payload.orders.length || offset >= total) break;
    }
    assert.equal(completed.length, total, '出库列表完整读取');
    const expectedCounts = Object.fromEntries(TODO_STATUSES.map((status) => [status, 0]));
    for (const order of completed) {
      if (order.withdrawn === true) continue;
      if (order.status !== 'COMPLETED') continue;
      if (Object.prototype.hasOwnProperty.call(expectedCounts, order.logistics_status)) {
        expectedCounts[order.logistics_status] += 1;
      }
    }
    await relaunch(harness, '/pages/home/index');
    await harness.waitForPage('pages/home/index');
    const home = await waitForData(
      harness,
      (data) => String(data.warehouseId) === String(WAREHOUSE_ID)
        && data.canPrewarehouseOutbound
        && data.outboundCountReady
        && !data.outboundCountLoading,
      '首页物流待办就绪',
    );
    const actualCounts = Object.fromEntries(
      home.outboundCountCards.map((card) => [card.key, card.count]),
    );
    assert.deepEqual(actualCounts, expectedCounts, '首页四项物流待办计数应排除已撤回单');
    assert.equal(
      home.outboundCountTotal,
      TODO_STATUSES.reduce((sum, status) => sum + expectedCounts[status], 0),
      '首页物流待办总数应排除已撤回单',
    );
    const withdrawnCompleted = completed.filter((order) => order.withdrawn === true);
    pass('首页物流待办四项计数与真实 API 口径一致（已排除已撤回单）', JSON.stringify({
      expectedCounts,
      actualCounts,
      completed_total: total,
      withdrawn_completed: withdrawnCompleted.length,
    }));
    await harness.screenshot('225-mini-home-counts');
    result.screenshots.push('screenshots/225-mini-home-counts.png');

    const after = {
      a: await snapshotOrder('a'),
      b: await snapshotOrder('b'),
      m: await snapshotOrder('m'),
    };
    for (const key of ['a', 'b', 'm']) {
      verifyOrderSnapshot(key, after[key]);
      assert.equal(
        hashJson(after[key]),
        hashJson(before[key]),
        `${key} API 详情前后一致（本批只读未修改）`,
      );
    }
    pass('API 只读后置：A/B/M 详情与前置快照逐字段一致，B 仍 withdrawn=true');

    result.api_snapshots = {
      a: { before_sha256: hashJson(before.a), after_sha256: hashJson(after.a) },
      b: { before_sha256: hashJson(before.b), after_sha256: hashJson(after.b) },
      m: { before_sha256: hashJson(before.m), after_sha256: hashJson(after.m) },
    };
    result.home_expected_counts = expectedCounts;
    result.home_actual_counts = actualCounts;
    result.finished_at = new Date().toISOString();
    result.status = 'PASSED';
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '225-mini-results.json'),
      `${JSON.stringify(result, null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '225-api-before-after.json'),
      `${JSON.stringify({
        note: '仅 GET 只读读取；sha256 基于键排序后的 API 详情 JSON，B before/after 相同。',
        orders: result.orders,
        api_snapshots: result.api_snapshots,
        b_after: {
          withdrawn: after.b.withdrawn,
          withdrawn_at: after.b.withdrawn_at,
          withdrawn_by: after.b.withdrawn_by,
          withdraw_reason: after.b.withdraw_reason,
          logistics_status: after.b.logistics_status,
          withdrawal_id: after.b.withdrawal && after.b.withdrawal.withdrawal_id,
        },
        home_expected_counts: expectedCounts,
        home_actual_counts: actualCounts,
      }, null, 2)}\n`,
    );
    console.log('[RESULT] M225 read-only verification PASSED');
  } catch (error) {
    result.finished_at = new Date().toISOString();
    result.status = 'FAILED';
    result.error = String(error && error.stack || error);
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '225-mini-results.json'),
      `${JSON.stringify(result, null, 2)}\n`,
    );
    harness.log('error', { message: String(error && error.message || error) });
    throw error;
  } finally {
    await harness.disconnect();
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exit(1);
});

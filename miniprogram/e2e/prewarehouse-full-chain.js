'use strict';

// F223: continue the SAME real demo batch left by the web Playwright part.
// The orchestrator (tools/e2e_full_chain/run.ps1) backs up sentry once and
// invokes this entry on that same database without restoring in between.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Harness } = require('./lib/harness');
const { ApiClient } = require('./lib/api');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const RUN_DIR = path.join(REPO_ROOT, '.run', 'e2e-full-chain');
const BATCH_FILE = path.join(RUN_DIR, 'batch.json');
const RESULT_FILE = path.join(RUN_DIR, 'mini-results.json');
const EVIDENCE_DIR = path.join(REPO_ROOT, 'docs', 'evidence', '223');
const PRE = '/shipyard/prewarehouse';
const WAREHOUSE_ID = 3;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const batch = readJson(BATCH_FILE);
  const m = batch.orders.m;
  const bOrder = batch.orders.b;
  const needB = batch.daily_needs.b;
  const api = new ApiClient();
  const harness = new Harness({
    evidenceDir: EVIDENCE_DIR,
    logFile: path.join(EVIDENCE_DIR, '223-mini-run.jsonl'),
  });
  const result = {
    started_at: new Date().toISOString(),
    warehouse_id: WAREHOUSE_ID,
    order_m: m.order_id,
    order_b: bOrder.order_id,
    cases: [],
    defects: [],
    context_errors: [],
  };
  let exitCode = 0;

  function pass(name, detail = '') {
    harness.log('case', { label: name, status: 'PASSED', detail });
    result.cases.push({ name, status: 'PASSED', detail });
  }

  function defect(name, expected, actual, severity = 'high') {
    const entry = { name, expected, actual, severity, at: new Date().toISOString() };
    result.defects.push(entry);
    harness.log('case', { label: name, status: 'DEFECT', detail: `${expected} / ${actual}` });
    console.error(`[DEFECT] ${name}: expected=${expected} actual=${actual}`);
  }

  async function reloadHomeAndVerify() {
    await harness.mini.reLaunch('/pages/home/index');
    await harness.waitForPage('pages/home/index');
    const summary = await api.get(`${PRE}/daily-needs/summary?warehouse_id=${WAREHOUSE_ID}`);
    const home = await harness.waitForData(
      (d) => String(d.warehouseId || '') === String(WAREHOUSE_ID)
        && d.dailySummaryReady
        && d.outboundCountReady,
      '首页日需汇总与物流待办就绪',
      30000,
    );
    assert.equal(home.canPrewarehouseOutbound, true, '主管应有出库/日需页面权限');
    assert.equal(home.dailySummaryTotal, summary.total, '首页日需总数应与真实 API 汇总一致');
    const unlinkedCard = (home.dailySummaryProgressCards || [])
      .find((item) => item.label === '待关联出库');
    assert.ok(unlinkedCard, '首页应有「待关联出库」卡');
    assert.equal(
      unlinkedCard.count,
      summary.approved_outbound_progress.UNLINKED,
      '撤回释放后首页「待关联出库」应等于 API UNLINKED',
    );
    return { summary, home };
  }

  async function logisticsAction({ label, counterparty, notes, reason }) {
    await harness.tapText('button', label);
    await harness.waitForData((d) => Boolean(d.formOpen), `${label} 表单打开`, 15000);
    let page = await harness.currentPage();
    if (counterparty) {
      const input = await page.$('.form-card input');
      assert.ok(input, `${label} 缺少对方输入框`);
      await input.input(counterparty);
    }
    if (reason) {
      const textarea = await page.$('.form-card textarea');
      assert.ok(textarea, `${label} 缺少撤销原因输入框`);
      await textarea.input(reason);
    } else if (notes) {
      const textarea = await page.$('.form-card textarea');
      if (textarea) await textarea.input(notes);
    }
    const submit = await page.$('.form-card .button-primary');
    assert.ok(submit, `${label} 缺少提交按钮`);
    await harness.tapElement(submit);
    await sleep(600);
  }

  async function waitOrder(predicate, label, timeoutMs = 30000) {
    return harness.waitUntil(async () => {
      const detail = await api.get(`${PRE}/outbound-orders/${m.order_id}`);
      return predicate(detail) ? detail : false;
    }, label, timeoutMs);
  }

  try {
    await harness.connect();
    await harness.login('demo_shipyard_manager');
    // Independent public-API client used only for read-back assertions of the
    // same real data (same account/password as the UI login above).
    await api.login('demo_shipyard_manager');
    // The API login defaults this demo user to warehouse 1; switch the real
    // session to DEMO-QD (warehouse_ids contains 3) before the work pages.
    const session = await harness.mini.callWxMethod('getStorageSync', 'shipyard_session');
    assert.ok(session && session.token, '登录后应有小程序 session');
    session.warehouseId = WAREHOUSE_ID;
    await harness.mini.callWxMethod('setStorageSync', 'shipyard_session', session);
    await harness.mini.reLaunch('/pages/home/index');
    await harness.waitForPage('pages/home/index');
    const homeState = await reloadHomeAndVerify();
    assert.ok(String(homeState.home.warehouseName || '').includes('启东')
      || String(homeState.home.warehouseName || '').includes('DEMO-QD'), '首页当前仓应为 DEMO-QD');
    await harness.screenshot('223-mini-01-home');
    pass('首页（DEMO-QD、日需/物流待办、权限卡、撤回释放 UNLINKED）');

    // 1) 清点页：真实加载本次已关闭的送货清单。
    await harness.mini.reLaunch('/pages/prewarehouse-count/index');
    await harness.waitForPage('pages/prewarehouse-count/index');
    const countData = await harness.waitForData(
      (d) => d.canUse && !d.listLoading && Array.isArray(d.deliveryNotes) && d.deliveryNotes.length > 0,
      '清点页送货清单加载完成',
      30000,
    );
    assert.equal(countData.listError, '', '清点页不应有加载错误');
    await harness.findText('.note-card', batch.delivery_note_no);
    await harness.screenshot('223-mini-02-count');
    pass('计数页真实加载并含本批送货单');

    // 2) 日需页：真实加载，且 B 已批准日需仍在（已释放，不再挂旧出库单）。
    await harness.mini.reLaunch('/pages/prewarehouse-daily-needs/index');
    await harness.waitForPage('pages/prewarehouse-daily-needs/index');
    const needsData = await harness.waitForData(
      (d) => d.canUse && d.listReady && !d.listError,
      '日需列表加载完成',
      30000,
    );
    assert.ok(Array.isArray(needsData.items), '日需列表 items 应为数组');
    await harness.findText('.daily-card', batch.rows.b.pallet_no);
    await harness.screenshot('223-mini-03-daily-needs');
    pass('日需页真实加载并含本批 B 已批准日需');

    // 3) 出库页：真实加载，M 已确认单在列表中。
    await harness.mini.reLaunch('/pages/prewarehouse-outbound/index');
    await harness.waitForPage('pages/prewarehouse-outbound/index');
    const outboundData = await harness.waitForData(
      (d) => d.canUse && !d.listLoading && Array.isArray(d.orders)
        && d.orders.some((order) => order.order_id === m.order_id),
      '出库列表含 M 订单',
      30000,
    );
    assert.equal(outboundData.listError, '', '出库页不应有加载错误');
    await harness.screenshot('223-mini-04-outbound');
    pass('出库页真实加载并含 M 已确认订单');

    // 4) 在库页：用真实搜索框查 K，打开详情确认移库后的当前库位。
    await harness.mini.reLaunch('/pages/prewarehouse-stock/index');
    await harness.waitForPage('pages/prewarehouse-stock/index');
    const stockReady = await harness.waitForData((d) => d.canUse && !d.loading, '在库页加载完成', 30000);
    assert.equal(stockReady.error, '', '在库页不应有加载错误');
    const stockPage = await harness.currentPage();
    const filterInput = await stockPage.$('.filter-input');
    assert.ok(filterInput, '在库页应有搜索框');
    await filterInput.input(batch.rows.k.pallet_no);
    await harness.tapText('.small-button', '搜索');
    await harness.waitForData(
      (d) => d.q === batch.rows.k.pallet_no && !d.loading && (d.objects || []).some((o) => o.object_id === batch.objects.k),
      '在库搜索命中 K 移库对象',
      30000,
    );
    const objectCard = await harness.findText('.object-card', batch.rows.k.pallet_no);
    await harness.tapElement(objectCard);
    await harness.waitForData(
      (d) => Boolean(d.detail) && !d.detailLoading && d.detailObjectId === batch.objects.k,
      '在库对象 K 详情加载完成',
      30000,
    );
    await harness.findText('.detail-card', batch.locations.k.current);
    await harness.screenshot('223-mini-05-stock');
    pass('在库页真实加载/搜索并看到 K 移库后的当前库位');

    // 5) 物流页：先验证 B（网页已撤回）的只读状态，再办理 M。
    await harness.mini.reLaunch('/pages/prewarehouse-outbound-logistics/index');
    await harness.waitForPage('pages/prewarehouse-outbound-logistics/index');
    await harness.waitForData(
      (d) => d.canUse && !d.listLoading && Array.isArray(d.orders)
        && d.orders.some((order) => order.order_id === m.order_id)
        && d.orders.some((order) => order.order_id === bOrder.order_id),
      '物流列表加载 A/B/M 所在完整集合',
      30000,
    );

    const orderBCard = await harness.findText('.order-card', bOrder.source_document_no);
    await harness.tapElement(orderBCard);
    const bPage = await harness.waitForData(
      (d) => !d.detailLoading && d.detail && String(d.detail.order_id) === String(bOrder.order_id),
      'B 撤回单物流详情加载',
      30000,
    ).then(() => harness.currentPage());
    // Plan 223 §3.5 expects: after an admin-side whole-order withdrawal the
    // miniprogram refresh shows read-only and NO further logistics write entry.
    // The current page has no withdrawn guard in deriveLogisticsActions; probe
    // the real UI and report a product defect instead of editing product code.
    const bData = await bPage.data();
    const bButtons = await bPage.$$('.action-card button');
    const bButtonTexts = [];
    for (const button of bButtons) bButtonTexts.push(String(await button.text() || '').trim());
    const actionFlags = [
      'canConfirmLoading', 'canConfirmShipment', 'canVoidLoading',
      'canRegisterHandover', 'canVoidShipment', 'canRegisterSignoff', 'canVoidHandover',
    ].filter((flag) => Boolean(bData[flag]));
    const bDetail = await api.get(`${PRE}/outbound-orders/${bOrder.order_id}`);
    assert.equal(bDetail.withdrawn, true, 'B 在共享 DB 中应为 withdrawn');
    assert.equal(bDetail.withdrawal.released_daily_need_ids.includes(needB.id), true, 'B 撤回应释放日需');
    if (bButtonTexts.length > 0 || actionFlags.length > 0) {
      await harness.screenshot('223-mini-DEFECT-withdrawn-has-write-entry');
      defect(
        '小程序物流详情未把已撤回整单显示为只读（仍有继续物流写入口）',
        '撤回后刷新详情应只读、无继续物流写入口/按钮',
        `仍显示按钮 [${bButtonTexts.join('、')}]，动作标志 [${actionFlags.join(',')}]；服务端该单 withdrawn=true`,
        'high',
      );
    } else {
      pass('撤回后 B 单小程序详情只读、无继续物流写入口');
    }

    // Go back to the list and open M; continue on the same real order.
    await harness.tapText('button', '← 返回整单列表');
    await harness.waitForData((d) => !d.detailOrderId && !d.listLoading, '返回物流列表', 15000);
    const orderMCard = await harness.findText('.order-card', m.source_document_no);
    await harness.tapElement(orderMCard);
    await harness.waitForData(
      (d) => !d.detailLoading && d.detail && String(d.detail.order_id) === String(m.order_id),
      'M 订单物流详情加载',
      30000,
    );
    await harness.screenshot('223-mini-06-m-initial');
    pass('物流页打开网页留下的 M 已确认未装车订单');

    // 6) 装车 → 发运 → 交接 → 撤销交接 → 重新交接 → 签收。
    const loadingNotes = `F223-mini-装车-${batch.tag}`;
    await logisticsAction({ label: '确认装车', notes: loadingNotes });
    const afterLoading = await waitOrder((d) => d.logistics_status === 'LOADED', '小程序装车确认落库');
    assert.equal(afterLoading.loading.loaded_by, 'demo_shipyard_manager');
    assert.equal(afterLoading.loading.notes, loadingNotes);
    assert.equal(afterLoading.loading_history.length, 1);
    await harness.waitForData((d) => !d.formOpen && d.detail && d.detail.logistics_status === 'LOADED', '小程序装车后页面刷新', 30000);
    await harness.screenshot('223-mini-07-loaded');
    pass('小程序确认装车（操作人/时间/备注与 API 一致）');

    await logisticsAction({ label: '确认发运', notes: `F223-mini-发运-${batch.tag}` });
    const afterShipment = await waitOrder((d) => d.logistics_status === 'SHIPPED', '小程序发运确认落库');
    assert.equal(afterShipment.shipment.confirmed_by, 'demo_shipyard_manager');
    assert.equal(afterShipment.shipment_history.length, 1);
    await harness.waitForData((d) => !d.formOpen && d.detail && d.detail.logistics_status === 'SHIPPED', '小程序发运后页面刷新', 30000);
    pass('小程序确认发运');

    const firstParty = `F223-mini交接甲-${batch.tag}`;
    await logisticsAction({ label: '登记交接', counterparty: firstParty, notes: `F223-mini-交接甲-${batch.tag}` });
    const afterHandover = await waitOrder((d) => d.logistics_status === 'HANDED_OVER', '小程序交接登记落库');
    assert.equal(afterHandover.handover.confirmed_by, 'demo_shipyard_manager');
    assert.equal(afterHandover.handover.counterparty, firstParty);
    assert.equal(afterHandover.handover_history.length, 1);
    await harness.waitForData((d) => !d.formOpen && d.detail && d.detail.logistics_status === 'HANDED_OVER', '小程序交接后页面刷新', 30000);
    await harness.screenshot('223-mini-08-handover');
    pass('小程序登记交接');

    const voidReason = `F223-mini演示撤销交接-${batch.tag}`;
    await logisticsAction({ label: '撤销交接', reason: voidReason });
    const afterVoidHandover = await waitOrder(
      (d) => d.logistics_status === 'SHIPPED' && d.handover_history.length === 1 && d.handover_history[0].voided_at,
      '小程序撤销交接落库',
    );
    assert.equal(afterVoidHandover.handover, null, '撤销交接后不应有 live 交接');
    assert.equal(afterVoidHandover.handover_history[0].void_reason, voidReason);
    assert.equal(afterVoidHandover.handover_history[0].voided_by, 'demo_shipyard_manager');
    assert.equal(afterVoidHandover.shipment_history.length, 1, '撤销交接不应删除发运历史');
    await harness.waitForData((d) => !d.formOpen && d.detail && d.detail.logistics_status === 'SHIPPED', '小程序撤销交接后页面刷新', 30000);
    await harness.screenshot('223-mini-09-handover-voided');
    pass('小程序撤销交接（作废人/原因/历史保留，状态退回已发运）');

    const secondParty = `F223-mini交接乙-${batch.tag}`;
    await logisticsAction({ label: '登记交接', counterparty: secondParty, notes: `F223-mini-交接乙-${batch.tag}` });
    const afterReHandover = await waitOrder(
      (d) => d.logistics_status === 'HANDED_OVER' && d.handover_history.length === 2,
      '小程序重新交接落库',
    );
    assert.equal(afterReHandover.handover.counterparty, secondParty);
    assert.equal(afterReHandover.handover_history.filter((item) => item.voided_at).length, 1);
    assert.equal(afterReHandover.handover_history.filter((item) => !item.voided_at).length, 1);
    await harness.waitForData((d) => !d.formOpen && d.detail && d.detail.logistics_status === 'HANDED_OVER', '小程序重新交接后页面刷新', 30000);
    pass('小程序重新登记交接（保留已作废旧历史）');

    const signParty = `F223-mini签收方-${batch.tag}`;
    await logisticsAction({ label: '登记签收', counterparty: signParty, notes: `F223-mini-签收-${batch.tag}` });
    const afterSignoff = await waitOrder(
      (d) => d.logistics_status === 'SIGNED' && d.signoff_history.filter((item) => !item.voided_at).length === 1,
      '小程序签收落库',
    );
    assert.equal(afterSignoff.signoff.confirmed_by, 'demo_shipyard_manager');
    assert.equal(afterSignoff.signoff.counterparty, signParty);
    assert.equal(afterSignoff.handover_history.length, 2);
    assert.equal(afterSignoff.loading_history.length, 1);
    assert.equal(afterSignoff.status, 'COMPLETED');
    await harness.waitForData((d) => !d.formOpen && d.detail && d.detail.logistics_status === 'SIGNED', '小程序签收后页面刷新', 30000);
    const signedPage = await harness.currentPage();
    const signedButtons = await signedPage.$$('.action-card button');
    assert.equal(signedButtons.length, 0, 'SIGNED 后现场办理区不应有任何写按钮（含撤销签收）');
    const signedButtonsByText = await signedPage.$$('button');
    for (const button of signedButtonsByText) {
      const text = String(await button.text() || '');
      assert.equal(text.includes('撤销签收'), false, 'SIGNED 后不应出现撤销签收入口');
    }
    await harness.findText('.page', signParty);
    await harness.findText('.page', '历史（');
    await harness.screenshot('223-mini-10-signed');
    pass('小程序登记签收：SIGNED 封口、无撤销签收/写入口、历史仍可读');

    // 7) 签收后再刷新首页，确认已签收桶/日需汇总的真实变化。
    const finalHome = await reloadHomeAndVerify();
    const signedCard = (finalHome.summary.approved_outbound_progress);
    assert.ok(signedCard.COMPLETED_SIGNED >= 1, '日需汇总应至少有已签收桶（真实 API）');
    await harness.screenshot('223-mini-11-home-after');
    pass('签收后首页日需汇总再次加载并与 API 一致');

    result.finished_at = new Date().toISOString();
    result.status = result.defects.length ? 'passed-with-product-defect' : 'passed';
    result.order_after = {
      status: afterSignoff.status,
      logistics_status: afterSignoff.logistics_status,
      loading_history: afterSignoff.loading_history.length,
      shipment_history: afterSignoff.shipment_history.length,
      handover_history: afterSignoff.handover_history.length,
      signoff_history: afterSignoff.signoff_history.length,
      signoff_confirmed_by: afterSignoff.signoff.confirmed_by,
      signoff_confirmed_at: afterSignoff.signoff.confirmed_at,
    };
  } catch (error) {
    exitCode = 1;
    result.status = 'failed';
    result.error = { message: error.message, stack: error.stack };
    console.error(`[ERROR] ${error.stack || error.message}`);
    try {
      await harness.screenshot('223-mini-FAILED');
    } catch (screenshotError) {
      console.error(`[ERROR] screenshot failed: ${screenshotError.message}`);
    }
  } finally {
    result.console_errors = harness.consoleErrors;
    result.exceptions = harness.exceptions;
    try {
      await harness.disconnect();
    } catch (disconnectError) {
      console.error(`[WARN] disconnect: ${disconnectError.message}`);
    }
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.writeFileSync(RESULT_FILE, `${JSON.stringify(result, null, 2)}\n`);
    // Keep the demo-batch source JSON in sync for the DB verification/report.
    try {
      const current = readJson(BATCH_FILE);
      current.mini = {
        status: result.status,
        order: m.order_id,
        result_file: RESULT_FILE,
        defects: result.defects,
        order_after: result.order_after || null,
      };
      fs.writeFileSync(BATCH_FILE, `${JSON.stringify(current, null, 2)}\n`);
    } catch (writeError) {
      console.error(`[WARN] batch update: ${writeError.message}`);
      if (exitCode === 0) exitCode = 1;
    }
  }
  process.exitCode = exitCode;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

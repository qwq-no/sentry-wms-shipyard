'use strict';

// F234: read-only mini-program final-UI screenshots for the user manual.
// Connects to the real WeChat DevTools simulator automation port (9420),
// uses the same DEMO-QD data set left by the F234 web recording, and performs
// no business writes (only login, navigation, opening detail views).

const fs = require('node:fs');
const path = require('node:path');
const { Harness } = require('./lib/harness');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EVIDENCE_DIR = path.join(REPO_ROOT, 'docs', 'evidence', '234', 'miniprogram');
const LOG_FILE = path.join(EVIDENCE_DIR, '234-mini-run.jsonl');
const META_FILE = path.join(EVIDENCE_DIR, '234-mini-screenshots.json');
const PASSWORD = process.env.F90_DEMO_PASSWORD;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!PASSWORD) throw new Error('缺少环境变量 F90_DEMO_PASSWORD');
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const harness = new Harness({ evidenceDir: EVIDENCE_DIR, logFile: LOG_FILE });
  const shots = [];
  const facts = {};

  async function shot(name, pagePath, description) {
    const filePath = await harness.screenshot(name);
    shots.push({
      name: `${name}.png`,
      page: pagePath,
      description,
      bytes: fs.statSync(filePath).size,
    });
    await sleep(300);
  }

  async function relaunch(pagePath) {
    await harness.mini.reLaunch(`/pages/${pagePath}/index`);
    return harness.waitForPage(`pages/${pagePath}/index`, 20000);
  }

  try {
    await harness.connect();

    // 01 login page: storage cleared, inputs empty, no password visible.
    await harness.clearSession();
    await harness.mini.reLaunch('/pages/login/index');
    await harness.waitForPage('pages/login/index', 20000);
    await sleep(1200);
    const loginInputs = await harness.data();
    harness.assert(!loginInputs.username && !loginInputs.password, '登录页截图前输入框应为空');
    await shot('01-登录页', 'pages/login/index', '登录页（已清空会话与输入值，无凭据）');

    // Login as the demo admin (all final-UI pages are visible to this role).
    await harness.login('demo_shipyard_admin', PASSWORD);
    // The mini-program's saved session defaults to the old warehouse (id 1).
    // Switch the SAME session to DEMO-QD (id 3), exactly like picking it on
    // the home warehouse picker, so every screenshot uses the recording data.
    const savedSession = await harness.mini.callWxMethod('getStorageSync', 'shipyard_session');
    harness.assert(savedSession && savedSession.token, '登录后应存在小程序会话');
    await harness.mini.callWxMethod('setStorageSync', 'shipyard_session', {
      ...savedSession,
      warehouseId: 3,
    });
    await harness.mini.reLaunch('/pages/home/index');
    await harness.waitForPage('pages/home/index', 20000);
    await harness.waitForData(
      (data) => Boolean(data.warehouseName)
        && data.dailySummaryReady === true
        && data.outboundCountReady === true,
      '首页汇总就绪',
      30000,
    );
    await harness.scrollTo(0);
    await sleep(900);
    const homeData = await harness.data();
    harness.assert(
      String(homeData.warehouseId) === '3' && String(homeData.warehouseName).includes('启东前置仓'),
      '首页应显示启东前置仓（warehouse_id=3）',
    );
    facts.home = await harness.data().then((data) => ({
      warehouseName: data.warehouseName,
      dailySummaryTotal: data.dailySummaryTotal,
      outboundCountTotal: data.outboundCountTotal,
    }));
    await shot('02-首页-现场作业入口', 'pages/home/index', '首页顶部：账号、固定仓库与现场作业入口');

    const homeDailyCard = await harness.findText('.work-card', '日需表');
    const homeDailyOffset = await homeDailyCard.offset();
    await harness.scrollTo(Math.max(0, Number(homeDailyOffset.top) - 170));
    await sleep(900);
    await shot('03-首页-待办汇总', 'pages/home/index', '首页待办：物流待办与日需待办汇总（入口卡片）');

    // Daily needs list + detail.
    await relaunch('prewarehouse-daily-needs');
    await harness.waitForData(
      (data) => data.canUse && data.listReady && Array.isArray(data.items) && data.items.length > 0,
      '日需列表',
      30000,
    );
    await harness.scrollTo(0);
    await sleep(800);
    const dailyData = await harness.data();
    facts.dailyNeeds = { total: dailyData.total, first: dailyData.items.slice(0, 4).map((item) => item.pallet_no_text) };
    await shot('04-日需表-列表', 'pages/prewarehouse-daily-needs/index', '日需表列表：申请状态、托盘号、申请人、需求时间与现场状态');

    const approvedCard = await harness.findText('.daily-card', 'D20FP140146');
    await harness.tapElement(approvedCard);
    await harness.waitForData((data) => Boolean(data.detail), '日需详情', 20000);
    await harness.scrollTo(0);
    await sleep(800);
    await shot('05-日需表-详情', 'pages/prewarehouse-daily-needs/index', '日需详情：字段、资源/配送员与申请信息');

    // Counting list.
    await relaunch('prewarehouse-count');
    await harness.waitForData(
      (data) => data.canUse && Array.isArray(data.deliveryNotes) && data.deliveryNotes.length > 0,
      '清点单据列表',
      30000,
    );
    await harness.scrollTo(0);
    await sleep(800);
    const countData = await harness.data();
    facts.counting = {
      total: countData.listTotal,
      notes: countData.deliveryNotes.slice(0, 4).map((item) => item.delivery_note_no),
    };
    await shot('06-前置仓清点-单据列表', 'pages/prewarehouse-count/index', '前置仓现场清点：待清点送货单列表与入口');

    // Stock list + detail.
    await relaunch('prewarehouse-stock');
    await harness.waitForData(
      (data) => data.canUse && Array.isArray(data.objects) && data.objects.length > 0,
      '在库列表',
      30000,
    );
    await harness.scrollTo(0);
    await sleep(800);
    const stockData = await harness.data();
    facts.stock = { total: stockData.total, pallets: stockData.objects.slice(0, 5).map((item) => item.pallet_no) };
    await shot('07-在库状态-列表', 'pages/prewarehouse-stock/index', '在库状态：按对象展示库位、数量与库存状态');

    const stockCard = await harness.findText('.object-card', 'D20FP140143');
    await harness.tapElement(stockCard);
    await harness.waitForData((data) => Boolean(data.detail), '在库详情', 20000);
    await harness.scrollTo(0);
    await sleep(800);
    await shot('08-在库状态-详情', 'pages/prewarehouse-stock/index', '在库对象详情：规格数量、库位、实收来源与库存状态');

    // Outbound list + withdrawn detail + signed detail.
    await relaunch('prewarehouse-outbound');
    await harness.waitForData(
      (data) => Array.isArray(data.orders) && data.orders.length > 0 && !data.listLoading,
      '出库单列表',
      30000,
    );
    await harness.scrollTo(0);
    await sleep(900);
    const outboundData = await harness.data();
    facts.outbound = {
      total: outboundData.total,
      first: outboundData.orders.slice(0, 4).map((item) => item.source_document_no_text),
    };
    await shot('09-出库单-列表', 'pages/prewarehouse-outbound/index', '出库单列表：状态、来源单据号、数量合计与行摘要');

    const withdrawnCard = await harness.findText('.order-card', 'QD-TH-20261229-05');
    await harness.tapElement(withdrawnCard);
    await harness.waitForData(
      (data) => Boolean(data.detail) && data.detail.order_id,
      '已撤回出库单详情',
      20000,
    );
    await harness.scrollTo(0);
    await sleep(900);
    await shot('10-出库单-已撤回详情', 'pages/prewarehouse-outbound/index', '已撤回出库单：已撤回入库标识、撤回原因、历史与只读状态');

    await harness.tapText('button', '返回列表');
    await harness.waitForData((data) => !data.detailOrderId, '返回出库单列表', 20000);
    await sleep(700);
    const signedCard = await harness.findText('.order-card', 'QD-TH-20261229-06');
    await harness.tapElement(signedCard);
    await harness.waitForData(
      (data) => Boolean(data.detail) && data.detail.order_id,
      '已签收出库单详情',
      20000,
    );
    await harness.scrollTo(0);
    await sleep(900);
    facts.signed = await harness.data().then((data) => ({
      source: data.detail.source_document_no_text,
      status: data.detail.status_text,
      withdrawn: data.detail.withdrawn,
    }));
    await shot('11-出库单-已签收详情', 'pages/prewarehouse-outbound/index', '已签收出库单：封口状态、无撤回入口（仅查看）');

    // Outbound logistics list + signed logistics detail.
    await relaunch('prewarehouse-outbound-logistics');
    await harness.waitForData(
      (data) => data.canUse
        && Array.isArray(data.filteredOrders)
        && data.filteredOrders.length > 0
        && !data.listLoading,
      '整单物流列表',
      30000,
    );
    await harness.scrollTo(0);
    await sleep(900);
    const logisticsData = await harness.data();
    facts.logistics = {
      total: logisticsData.total,
      first: logisticsData.filteredOrders.slice(0, 4).map((item) => item.source_document_no_text),
    };
    await shot('12-整单出库物流-列表', 'pages/prewarehouse-outbound-logistics/index', '整单出库物流：已确认整单的物流状态与阶段操作入口');

    const logisticsCard = await harness.findText('.order-card', 'QD-TH-20261229-06');
    await harness.tapElement(logisticsCard);
    await harness.waitForData(
      (data) => Boolean(data.detail) && data.detail.order_id,
      '物流详情',
      20000,
    );
    await harness.scrollTo(0);
    await sleep(900);
    await shot('13-整单出库物流-已签收详情', 'pages/prewarehouse-outbound-logistics/index', '整单物流详情：装车、发运、交接、签收历史与只读封口');

    await harness.assertNoUncaught();

    const meta = {
      generated_at: new Date().toISOString(),
      environment: 'WeChat DevTools simulator via miniprogram-automator ws://127.0.0.1:9420 (not a real device)',
      account: 'demo_shipyard_admin',
      data_set: 'sentry / DEMO-QD (warehouse_id=3), same data set as the F234 web recording (no restore, no seed)',
      script: 'miniprogram/e2e/prewarehouse-screenshots-234.js',
      screenshots: shots,
      facts,
      console_errors: harness.consoleErrors.length,
      exceptions: harness.exceptions.length,
    };
    fs.writeFileSync(META_FILE, `${JSON.stringify(meta, null, 2)}\n`);
    console.log(`F234 mini screenshots OK: ${shots.length} files`);
  } catch (error) {
    harness.log('error', { message: 'F234 mini screenshots failed', detail: String(error && error.stack ? error.stack : error) });
    try {
      await harness.screenshot('zz-failure', {});
    } catch {
      // best effort
    }
    throw error;
  } finally {
    await harness.disconnect().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

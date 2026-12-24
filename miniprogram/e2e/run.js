'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ApiClient, sleep } = require('./lib/api');
const { Harness } = require('./lib/harness');
const { selectStockTicket } = require('./lib/stock-tickets');
const { createTwoPalletStockTicket } = require('./lib/inbound-fixture');

const FIXTURES = path.resolve(__dirname, 'fixtures');
const EVIDENCE_DIR = path.resolve(__dirname, '../../docs/evidence/115');
const RECEIVER = 'demo_shipyard_receiver';
const OUTBOUND = 'demo_shipyard_outbound';
const MANAGER = 'demo_shipyard_manager';
const ADMIN = 'demo_shipyard_admin';
const VIEWER = 'demo_shipyard_viewer';
const PASSWORD = process.env.F90_DEMO_PASSWORD;
if (!PASSWORD) throw new Error('缺少环境变量 F90_DEMO_PASSWORD');
const API_BASE = process.env.F90_API_BASE || 'http://127.0.0.1:5000/api';

function fixture(name) {
  return path.join(FIXTURES, name);
}

function withUi(h, api, evidence) {
  async function modalWait(title) {
    return h.waitUntil(async () => {
      const modals = await h.modals();
      return modals.find((item) => item.title === title) || null;
    }, `modal ${title}`, 60000);
  }

  async function findButton(card, text) {
    return h.findTextIn(card, 'button', text);
  }

  async function clickTextUntil(text, predicate, label, timeoutMs = 8000) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const button = await h.findText('button', text);
      await h.tapElement(button);
      try {
        return await h.waitForData(predicate, label, timeoutMs);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async function waitScans(count, timeoutMs = 60000) {
    return h.waitForData(
      (data) => Array.isArray(data.scans) && data.scans.length === count,
      `scans=${count}`,
      timeoutMs,
    );
  }

  async function selectedOrder(orderId) {
    return h.waitForData(
      (data) => data.selectedOrder
        && data.selectedOrder.order.outbound_order_id === orderId,
      `order ${orderId} selected`,
      20000,
    );
  }

  async function runCase(caseId, title, fn) {
    const started = Date.now();
    h.log('case', { case: caseId, title, status: 'start' });
    try {
      await fn();
      h.log('case', {
        case: caseId,
        title,
        status: 'PASS',
        durationMs: Date.now() - started,
      });
      evidence.cases.push({ case: caseId, title, status: 'PASS', durationMs: Date.now() - started });
    } catch (error) {
      h.log('error', {
        case: caseId,
        title,
        message: error.message,
        stack: error.stack,
      });
      evidence.cases.push({ case: caseId, title, status: 'FAIL', message: error.message });
      throw error;
    }
  }

  return {
    clickTextUntil,
    findButton,
    h,
    modalWait,
    runCase,
    selectedOrder,
    waitScans,
  };
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const evidence = {
    startedAt: new Date().toISOString(),
    apiBase: API_BASE,
    fixtures: {},
    ocrCalls: 0,
    cases: [],
    warnings: [],
  };
  const h = await new Harness({
    evidenceDir: EVIDENCE_DIR,
    logFile: path.join(EVIDENCE_DIR, '115-run.jsonl'),
  }).connect();
  const admin = new ApiClient({ baseUrl: API_BASE });
  await admin.login(ADMIN, PASSWORD);
  const ctx = withUi(h, admin, evidence);

  try {
    const twoPalletFixture = await createTwoPalletStockTicket(admin);
    const outboundTicketA = twoPalletFixture.ticket;
    const outboundTicketB = await selectStockTicket(admin, {
      excludeTicketIds: [outboundTicketA.ticket_id],
    });
    const orderA = await admin.createOutboundOrderForTicket(outboundTicketA.ticket_id);
    const orderB = await admin.createOutboundOrderForTicket(outboundTicketB.ticket_id);
    const shortageOrder = await admin.createShortageOrder();
    evidence.fixtures = {
      outboundA: {
        orderId: orderA.orderId,
        orderNo: orderA.orderNo,
        taskId: orderA.taskId,
        ticketId: outboundTicketA.ticket_id,
        ticketNo: outboundTicketA.ticket_no,
        fixtureManifestNo: twoPalletFixture.manifestNo,
        fixtureBatchId: twoPalletFixture.batchId,
        fixtureBinId: twoPalletFixture.binId,
      },
      outboundB: {
        orderId: orderB.orderId,
        orderNo: orderB.orderNo,
        taskId: orderB.taskId,
        ticketId: outboundTicketB.ticket_id,
        ticketNo: outboundTicketB.ticket_no,
      },
      shortageOrder: {
        orderId: shortageOrder.orderId,
        orderNo: shortageOrder.orderNo,
      },
    };
    h.log('fixtures', evidence.fixtures);

    await ctx.runCase('M01', '登录、角色与首页卡片', async () => {
      await h.clearSession();
      await h.mini.reLaunch('/pages/login/index');
      await h.waitForPage('pages/login/index');
      const inputs = await h.page.$$('.input');
      await inputs[0].input(ADMIN);
      await inputs[1].input('wrong-password');
      await (await h.page.$('button')).tap();
      await sleep(1600);
      h.equal((await h.currentPage()).path, 'pages/login/index', '密码错误不能进入首页');
      const toasts = await h.toasts();
      h.assert(toasts.length > 0, '密码错误应有可读提示');
      h.assert(
        !String(toasts[toasts.length - 1].title).includes('Invalid username'),
        '密码错误提示不能是 raw code',
      );
      evidence.warnings.push(
        `登录密码错误时全局 401 分支提示为“${toasts[toasts.length - 1].title}”，未进入首页。`,
      );

      const roles = [
        { name: RECEIVER, canReceive: true, outbound: false, scan: true, status: true, prewarehouse: true },
        { name: OUTBOUND, canReceive: false, outbound: true, scan: false, status: true, prewarehouse: false },
        { name: MANAGER, canReceive: true, outbound: true, scan: true, status: true, prewarehouse: true },
        { name: ADMIN, canReceive: true, outbound: true, scan: true, status: true, prewarehouse: true },
        { name: VIEWER, canReceive: false, outbound: false, scan: false, status: true, prewarehouse: false },
      ];
      for (const role of roles) {
        await h.login(role.name, PASSWORD);
        const page = await h.waitForPage('pages/home/index');
        const data = await page.data();
        h.equal(data.canReceive, role.canReceive, `${role.name} canReceive`);
        h.equal(data.canInboundScan, role.scan, `${role.name} canInboundScan`);
        h.equal(data.canOutbound, role.outbound, `${role.name} canOutbound`);
        h.equal(data.canTicketStatus, role.status, `${role.name} canTicketStatus`);
        h.equal(data.canPrewarehouseReceipt, role.prewarehouse, `${role.name} canPrewarehouseReceipt`);
        h.equal(
          (await page.$$('.work-card')).length,
          Number(role.scan) + Number(role.status) + Number(role.outbound) + Number(role.prewarehouse),
          `${role.name} 首页作业卡数量`,
        );
        h.equal((await page.$$('.scan-card')).length, role.scan ? 1 : 0, `${role.name} 入库扫描卡数量`);
        h.equal((await page.$$('.status-card')).length, role.status ? 1 : 0, `${role.name} 票货状态卡数量`);
        h.equal((await page.$$('.outbound-card')).length, role.outbound ? 1 : 0, `${role.name} 出库卡数量`);
        h.equal(
          (await page.$$('.prewarehouse-card')).length,
          role.prewarehouse ? 1 : 0,
          `${role.name} 前置仓现场实收卡数量`,
        );
        const functions = data.session?.user?.allowed_functions || [];
        if (Array.isArray(data.session?.user?.allowed_functions)) {
          h.equal(functions.includes('shipyard_receive'), role.canReceive, `${role.name} 收货功能位与权限`);
          h.equal(functions.includes('shipyard_outbound'), role.outbound, `${role.name} 功能位与出库卡一致`);
        }
        if (role.name === RECEIVER) await h.screenshot('m01-home-receiver');
        if (role.name === VIEWER) await h.screenshot('m01-home-viewer');
      }
    });

    await ctx.runCase('M02', '新入库扫描入口与批次只读列表', async () => {
      await h.login(RECEIVER, PASSWORD);
      await h.openHomeCard('inbound-scan');
      const data = await h.waitForData(
        (next) => Array.isArray(next.manifests)
          && Array.isArray(next.batches)
          && !next.loading,
        '入库扫描页加载',
        20000,
      );
      const manifests = await admin.get('/shipyard/inbound/manifests?warehouse_id=1');
      h.equal(data.error, '', '入库扫描页不应有错误');
      h.equal(data.manifests.length, (manifests.manifests || []).length, '清单数与 API 一致');
      h.assert(
        data.batches.every((batch) => batch.status === 'OPEN'),
        '入口只展示 OPEN 批次',
      );
      h.assert(data.manifests.every((manifest) => manifest.feature_title), '清单应有功能标题');
      await h.screenshot('m02-inbound-scan');
      await h.mini.navigateBack();
      await h.waitForPage('pages/home/index');
    });

    await ctx.runCase('M03', '票货状态只读查询入口', async () => {
      await h.login(VIEWER, PASSWORD);
      await h.openHomeCard('ticket-status');
      const data = await h.waitForData(
        (next) => !next.loading && Array.isArray(next.tickets),
        '票货状态页加载',
        20000,
      );
      h.equal(data.warehouseId, '1', '票货状态页沿用首页仓库');
      h.equal(data.error, '', '票货状态页不应有错误');
      h.assert(data.total >= data.tickets.length, '票货总数不小于当前页数');
      await h.screenshot('m03-ticket-status');
      await h.mini.navigateBack();
      await h.waitForPage('pages/home/index');
    });

    await ctx.runCase('M04', '出库单列表、筛选与任务信息', async () => {
      await h.login(OUTBOUND, PASSWORD);
      await h.openHomeCard('outbound');
      await h.waitForData(
        (data) => Array.isArray(data.orders) && data.orders.length && !data.loading,
        '出库单列表',
        20000,
      );
      const card = await h.findCard(orderA.orderNo);
      await h.tapElement(card);
      let data = await ctx.selectedOrder(orderA.orderId);
      h.assert(data.selectedOrder.tasks.length >= 1, '出库单应有整票任务');
      const task = data.selectedOrder.tasks.find((item) => item.task_id === orderA.taskId)
        || data.selectedOrder.tasks[0];
      h.equal(task.status, 'PENDING', '任务应为待出库');
      h.assert(String(task.suffix_text).includes('1-1'), '任务应展示托盘后缀 1-1');
      h.assert(String(task.suffix_text).includes('1-2'), '任务应展示托盘后缀 1-2');
      h.assert(String(task.location_path_snapshot).length > 0, '任务应展示存放区域');
      h.assert(data.selectedOrder.order.status === 'PENDING', '出库单应为 PENDING');
      await h.screenshot('m04-outbound-list');

      await h.tapText('.filter', '已完成');
      await h.waitForData((next) => next.filter === 'outbound', '已完成筛选');
      h.equal((await h.data()).visibleTasks.length, 0, '出库前已完成筛选应为空');
      await h.tapText('.filter', '全部');
      await h.waitForData((next) => next.filter === 'all', '全部筛选');
      h.assert((await h.data()).visibleTasks.length >= 1, '全部筛选应有任务');
      await h.tapText('.filter', '待出库');
      await h.waitForData((next) => next.filter === 'pending', '待出库筛选');
      h.assert((await h.data()).visibleTasks.length >= 1, '待出库筛选应有任务');

      const taskCard = await h.findText('.task-card', outboundTicketA.ticket_no);
      const open = await ctx.findButton(taskCard, '开始整票出库');
      await h.tapElement(open);
      await h.waitForPage('pages/outbound/task');
      await h.waitForData(
        (next) => next.task && next.task.task_id === orderA.taskId && !next.busy,
        '整票任务加载',
        20000,
      );
    });

    await ctx.runCase('M05', '真实 OCR 两托核验与整票出库', async () => {
      let data = await h.data();
      h.equal(data.task.status, 'PENDING', '任务初始状态');
      h.equal(data.task.expected_tag_suffixes.length, 2, '任务应有两托');
      h.equal(data.can_confirm, false, '未拍齐不能确认');
      h.equal((await h.page.$$('.exception-button')).length, 0, '出库员不应看到异常放行入口');
      await h.useFixture(fixture('label-H9909-1-3.png'), 'f90-wrong-outbound.png');
      await h.clearModals();
      let capture = await h.page.$('.button-secondary');
      await h.tapElement(capture);
      const mismatch = await ctx.modalWait('吊牌未通过');
      h.assert(mismatch.content.includes('物料编码不一致'), '错配吊牌应被拒绝');
      evidence.ocrCalls += 1;
      h.equal((await h.data()).scans.length, 0, '错配不能计入出库核销');

      for (const [suffix, file, sandbox] of [
        ['1-1', 'label-H415E5CF-1-1.png', 'f90-H415E5CF-1-1.png'],
        ['1-2', 'label-H415E5CF-1-2.png', 'f90-H415E5CF-1-2.png'],
      ]) {
        await h.useFixture(fixture(file), sandbox);
        await h.clearModals();
        capture = await h.page.$('.button-secondary');
        await h.tapElement(capture);
        evidence.ocrCalls += 1;
        data = await ctx.waitScans(data.scans.length + 1);
        h.assert(data.scans.some((item) => item.suffix === suffix), `OCR 识别 ${suffix}`);
      }
      h.equal(data.scans.length, 2, '两托均已识别');
      h.equal(data.can_confirm, true, '拍齐后可以确认整票出库');
      evidence.fixtures.outboundA.scanIds = data.scans.map((item) => ({
        suffix: item.suffix,
        photoId: item.photo.photo_id,
        recognitionId: item.recognition.recognition_id,
      }));
      await h.screenshot('m05-task-scans');
      await h.clearModals();
      const confirm = await h.findText('button', '确认整票已出库');
      await h.tapElement(confirm);
      let navigated = false;
      try {
        await h.waitForPage('pages/outbound/index', 5000);
        navigated = true;
      } catch {
        navigated = false;
      }
      if (!navigated) {
        const still = await h.data();
        if (still.task && still.task.status === 'PENDING' && !still.busy) {
          const retry = await h.findText('button', '确认整票已出库');
          await h.tapElement(retry);
        }
      }
      await h.waitForPage('pages/outbound/index', 15000);
      const order = await h.waitUntil(async () => {
        const detail = await admin.getOrder(orderA.orderId);
        return detail.order.status === 'OUTBOUND' ? detail : null;
      }, '出库单 OUTBOUND', 30000);
      const task = order.tasks.find((item) => item.task_id === orderA.taskId);
      h.equal(task.status, 'OUTBOUND', '任务状态');
      const ticket = await admin.getTicket(outboundTicketA.ticket_id);
      h.equal(Number(ticket.on_hand_quantity), 0, '整票出库后库存归零');
      h.equal(ticket.status, 'OUTBOUND', '票状态 OUTBOUND');
      const audit = await h.waitUntil(async () => {
        const rows = await admin.auditEntries('SHIPYARD_TICKET_OUTBOUND');
        return rows.find((row) => row.details?.ticket_id === outboundTicketA.ticket_id
          && row.details?.task_id === orderA.taskId) || null;
      }, '出库审计', 20000);
      h.assert(audit, '整票出库审计应存在');
      evidence.fixtures.outboundA.outboundAuditId = audit.log_id;
      h.log('evidence', {
        case: 'M05',
        orderNo: orderA.orderNo,
        taskStatus: task.status,
        ticketStatus: ticket.status,
        onHand: ticket.on_hand_quantity,
        auditId: audit.log_id,
        tagSuffixes: audit.details.tag_suffixes,
      });
    });

    await ctx.runCase('M06', '整单装车与缺口提示', async () => {
      const shortageData = await admin.getOrder(shortageOrder.orderId);
      h.assert(Number(shortageData.summary?.shortage_line_count) > 0, '缺口夹具应有库存缺口');
      h.assert((shortageData.tasks || []).length === 0, '缺口夹具不应生成可出库任务');
      const shortageCard = await h.findCard(shortageOrder.orderNo);
      await h.tapElement(shortageCard);
      const shortagePage = await h.waitForData(
        (data) => data.selectedOrder
          && data.selectedOrder.order.outbound_order_id === shortageOrder.orderId,
        '打开缺口出库单',
      );
      h.assert(
        Number(shortagePage.selectedOrder.summary.shortage_line_count) > 0,
        '缺口出库单应有库存缺口',
      );
      const shortageButtons = await h.page.$$('button');
      const shortageButtonTexts = [];
      for (const button of shortageButtons) shortageButtonTexts.push(String(await button.text()));
      h.assert(
        !shortageButtonTexts.some((text) => text.includes('确认整单装车')),
        '缺口出库单不应显示装车确认按钮',
      );
      await h.screenshot('m06-shortage-order');
      const orderCard = await h.findCard(orderA.orderNo);
      await h.tapElement(orderCard);
      await h.waitForData(
        (data) => data.selectedOrder
          && data.selectedOrder.order.outbound_order_id === orderA.orderId
          && data.selectedOrder.order.status === 'OUTBOUND',
        '装车确认入口',
      );
      await h.queueModal({ confirm: true, content: 'F90 E2E 整单装车' });
      await h.clearModals();
      await ctx.clickTextUntil(
        '确认整单装车',
        (data) => data.selectedOrder
          && data.selectedOrder.order.status === 'LOADED',
        '整单装车完成',
        15000,
      );
      const order = await h.waitUntil(async () => {
        const detail = await admin.getOrder(orderA.orderId);
        return detail.order.status === 'LOADED' ? detail : null;
      }, '整单 LOADED', 30000);
      h.equal(order.order.status, 'LOADED', '装车后订单状态');
      const audit = await h.waitUntil(async () => {
        const rows = await admin.auditEntries('SHIPYARD_OUTBOUND_LOADED');
        return rows.find((row) => row.details?.outbound_order_id === orderA.orderId) || null;
      }, '装车审计', 20000);
      h.assert(audit, '装车审计应存在');
      h.assert(audit.details.notes.includes('F90 E2E'), '装车备注应写入审计');
      evidence.fixtures.outboundA.loadingAuditId = audit.log_id;
      h.log('evidence', { case: 'M06', orderStatus: order.order.status, auditId: audit.log_id });
      await h.screenshot('m06-loaded');
    });

    await ctx.runCase('M07', '登记签收、回单照片与重进可见', async () => {
      await h.waitForData(
        (data) => data.selectedOrder
          && data.selectedOrder.order.outbound_order_id === orderA.orderId
          && data.selectedOrder.order.status === 'LOADED'
          && !data.handoverVisible,
        '待登记签收',
      );
      await ctx.clickTextUntil(
        '登记签收',
        (data) => data.handoverVisible === true,
        '签收表单',
      );
      await ctx.clickTextUntil(
        '提交签收',
        (data) => data.handoverError === '请填写签收人姓名',
        '签收人必填校验',
      );
      const nameInput = await h.page.$('.handover-sheet input');
      const noteInput = await h.page.$('.handover-sheet textarea');
      await nameInput.input('外场收货人-李四');
      await noteInput.input('F90 E2E 签收备注');
      await h.useFixture(fixture('acceptance-DN-559368D6.png'), 'f90-handover.png');
      await ctx.clickTextUntil(
        '拍照或从相册选',
        (data) => Boolean(data.handoverPhotoPath),
        '选择回单照片',
      );
      await h.screenshot('m07-handover-form');
      await ctx.clickTextUntil(
        '提交签收',
        (data) => data.handoverVisible === false && data.handoverBusy === false,
        '签收提交完成',
        15000,
      );
      const detail = await h.waitUntil(async () => {
        const data = await admin.getOrder(orderA.orderId);
        return (data.handovers || []).some((item) => item.received_by === '外场收货人-李四')
          ? data
          : null;
      }, '签收记录', 30000);
      const handover = detail.handovers.find((item) => item.received_by === '外场收货人-李四');
      h.assert(handover, '签收记录应存在');
      h.assert(handover.photo?.photo_id, '回单照片应已上传');
      h.equal(handover.note, 'F90 E2E 签收备注', '签收备注');
      const audit = await h.waitUntil(async () => {
        const rows = await admin.auditEntries('SHIPYARD_OUTBOUND_HANDOVER');
        return rows.find((row) => row.details?.outbound_order_id === orderA.orderId
          && row.details?.received_by === '外场收货人-李四') || null;
      }, '签收审计', 20000);
      h.assert(audit, '签收审计应存在');
      evidence.fixtures.outboundA.handoverId = handover.handover_id;
      evidence.fixtures.outboundA.handoverAuditId = audit.log_id;
      h.log('evidence', {
        case: 'M07',
        handoverId: handover.handover_id,
        receivedBy: handover.received_by,
        hasPhoto: Boolean(handover.photo?.photo_id),
        auditId: audit.log_id,
      });
      await h.screenshot('m07-handover-record');

      await h.mini.navigateBack();
      await h.waitForPage('pages/home/index');
      await h.openHomeCard('outbound');
      await h.waitForData(
        (data) => Array.isArray(data.orders) && data.orders.length && !data.loading,
        '重进出库单列表',
      );
      const card = await h.findCard(orderA.orderNo);
      await h.tapElement(card);
      await h.waitForData(
        (data) => data.selectedOrder
          && data.selectedOrder.order.outbound_order_id === orderA.orderId
          && (data.selectedOrder.handovers || []).some(
            (item) => item.handover_id === handover.handover_id,
          ),
        '重进后签收记录可见',
        20000,
      );
      h.log('evidence', { case: 'M07', reopened: true });
    });

    await ctx.runCase('M08', '主管逐托异常放行并确认出库', async () => {
      await h.login(MANAGER, PASSWORD);
      await h.openHomeCard('outbound');
      await h.waitForData(
        (data) => Array.isArray(data.orders) && data.orders.length && !data.loading,
        '主管出库单列表',
      );
      const orderCard = await h.findCard(orderB.orderNo);
      await h.tapElement(orderCard);
      await ctx.selectedOrder(orderB.orderId);
      const taskCard = await h.findText('.task-card', outboundTicketB.ticket_no);
      const open = await ctx.findButton(taskCard, '开始整票出库');
      await h.tapElement(open);
      await h.waitForPage('pages/outbound/task');
      let data = await h.waitForData(
        (next) => next.task && next.task.task_id === orderB.taskId && !next.busy,
        '主管异常任务加载',
        20000,
      );
      h.equal(data.canReportException, true, '主管应可异常放行');
      const suffixes = data.task.expected_tag_suffixes.slice();
      h.equal(suffixes.length, 2, '异常夹具应有两托');

      for (const suffix of suffixes) {
        await h.useFixture(fixture('acceptance-DN-559368D6.png'), 'f90-exception.png');
        await h.queueModal({
          confirm: true,
          content: 'F90 E2E：吊牌破损，按异常放行',
        });
        await h.clearModals();
        data = await ctx.clickTextUntil(
          '吊牌缺失/破损',
          (next) => (next.exceptions || []).some(
            (item) => item.suffix === suffix && item.ready && item.photo_count === 3,
          ),
          `异常放行 ${suffix}`,
          20000,
        );
        const record = data.exceptions.find((item) => item.suffix === suffix);
        h.equal(record.photo_count, 3, `托盘 ${suffix} 三张照片`);
        h.assert(record.photos.PALLET?.photo_id, '实物照片');
        h.assert(record.photos.AREA?.photo_id, '区域照片');
        h.assert(record.photos.EXCEPTION?.photo_id, '说明照片');
      }
      h.equal(data.ready_exceptions.length, 2, '两托异常放行就绪');
      h.equal(data.can_confirm, true, '异常留证齐备后可确认整票出库');
      await h.screenshot('m08-exception-ready');
      await h.clearModals();
      const confirm = await h.findText('button', '确认整票已出库');
      await h.tapElement(confirm);
      let navigated = false;
      try {
        await h.waitForPage('pages/outbound/index', 5000);
        navigated = true;
      } catch {
        navigated = false;
      }
      if (!navigated) {
        const still = await h.data();
        if (still.task && still.task.status === 'PENDING' && !still.busy) {
          const retry = await h.findText('button', '确认整票已出库');
          await h.tapElement(retry);
        }
      }
      await h.waitForPage('pages/outbound/index', 15000);
      const order = await h.waitUntil(async () => {
        const detail = await admin.getOrder(orderB.orderId);
        return detail.order.status === 'OUTBOUND' ? detail : null;
      }, '异常整票出库', 30000);
      h.equal(order.order.status, 'OUTBOUND', '异常放行后订单状态');
      const auditRows = await admin.auditEntries('SHIPYARD_OUTBOUND_EXCEPTION');
      const taskAudits = auditRows.filter((row) => row.details?.task_id === orderB.taskId);
      h.assert(taskAudits.length >= 2, '异常放行审计应逐托记录');
      evidence.fixtures.outboundB.exceptionAuditIds = taskAudits.map((row) => row.log_id);
      h.log('evidence', {
        case: 'M08',
        orderStatus: order.order.status,
        exceptionAudits: taskAudits.length,
        suffixReasons: taskAudits.map((row) => ({
          suffix: row.details.tag_suffix,
          reason: row.details.reason,
        })),
      });
    });

    await h.assertNoUncaught();
    evidence.finishedAt = new Date().toISOString();
    evidence.status = 'PASS';
    evidence.consoleErrors = h.consoleErrors;
    evidence.exceptions = h.exceptions;
    h.log('summary', {
      status: 'PASS',
      cases: evidence.cases.length,
      ocrCalls: evidence.ocrCalls,
      warnings: evidence.warnings.length,
    });
  } catch (error) {
    evidence.finishedAt = new Date().toISOString();
    evidence.status = 'FAIL';
    evidence.error = error.message;
    evidence.consoleErrors = h.consoleErrors;
    evidence.exceptions = h.exceptions;
    h.log('summary', { status: 'FAIL', error: error.message });
    throw error;
  } finally {
    await h.disconnect();
    const summaryPath = path.join(EVIDENCE_DIR, '115-run.json');
    fs.writeFileSync(summaryPath, `${JSON.stringify(evidence, null, 2)}\n`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

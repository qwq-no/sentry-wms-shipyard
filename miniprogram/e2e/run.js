'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { ApiClient, sleep } = require('./lib/api');
const { Harness } = require('./lib/harness');
const { buildReceiptConfirmation } = require('../utils/payload');
const { splitGroups } = require('../utils/receipt');

const FIXTURES = path.resolve(__dirname, 'fixtures');
const RECEIVE_TICKET_NO = 'SY-20261209-4E33A37AA897';
const OUTBOUND_A_TICKET_NO = 'SY-20261211-0F8077A0E811';
const OUTBOUND_B_TICKET_NO = 'SY-20261211-0EE9CC0D00FD';
const FAILURE_TICKET_NO = 'SY-20261211-EA9D2D30B722';
const FAILURE_MANIFEST_NO = 'IN-B39-EVID-844B624E';
const RECEIVER = 'demo_shipyard_receiver';
const OUTBOUND = 'demo_shipyard_outbound';
const MANAGER = 'demo_shipyard_manager';
const ADMIN = 'demo_shipyard_admin';
const VIEWER = 'demo_shipyard_viewer';
const PASSWORD = process.env.F90_DEMO_PASSWORD || 'ShipyardDemo2026!';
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

  async function apiWait(check, label, timeoutMs = 20000) {
    return h.waitUntil(check, label, timeoutMs);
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

  async function receiptByTicket(ticketId, expectedCount = 1) {
    return h.waitUntil(async () => {
      const ticket = await api.getTicket(ticketId);
      if (ticket.status !== 'IN_STOCK' || Number(ticket.received_quantity) !== 12) {
        return null;
      }
      return ticket;
    }, 'receive ticket IN_STOCK', 30000);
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
    apiWait,
    clickTextUntil,
    findButton,
    h,
    modalWait,
    receiptByTicket,
    runCase,
    selectedOrder,
    waitScans,
  };
}

async function findManifestForTicket(api, ticketId) {
  const data = await api.get('/shipyard/inbound/manifests?warehouse_id=1');
  for (const manifest of data.manifests || []) {
    const detail = await api.getManifest(manifest.manifest_id);
    if ((detail.tickets || []).some((ticket) => ticket.ticket_id === ticketId)) {
      return detail;
    }
  }
  throw new Error(`没有找到包含票 ${ticketId} 的入库清单`);
}

async function ticketByNo(api, status, ticketNo) {
  const data = await api.listTickets(status);
  const ticket = (data.items || []).find((item) => item.ticket_no === ticketNo);
  if (!ticket) throw new Error(`没有找到 ${status} 票 ${ticketNo}`);
  return ticket;
}

function manifestStatus(detail) {
  return detail?.manifest?.status || detail?.status || '';
}

async function main() {
  const evidence = {
    startedAt: new Date().toISOString(),
    apiBase: API_BASE,
    fixtures: {},
    ocrCalls: 0,
    cases: [],
    warnings: [],
  };
  const h = await new Harness().connect();
  const admin = new ApiClient({ baseUrl: API_BASE });
  const receiverApi = new ApiClient({ baseUrl: API_BASE });
  await admin.login(ADMIN, PASSWORD);
  await receiverApi.login(RECEIVER, PASSWORD);
  const ctx = withUi(h, admin, evidence);

  try {
    const receiveTicket = await ticketByNo(admin, 'PARTIAL', RECEIVE_TICKET_NO);
    const receiveManifest = await findManifestForTicket(admin, receiveTicket.ticket_id);
    const outboundTicketA = await ticketByNo(admin, 'IN_STOCK', OUTBOUND_A_TICKET_NO);
    const outboundTicketB = await ticketByNo(admin, 'IN_STOCK', OUTBOUND_B_TICKET_NO);
    const orderA = await admin.createOutboundOrderForTicket(outboundTicketA.ticket_id);
    const orderB = await admin.createOutboundOrderForTicket(outboundTicketB.ticket_id);
    const shortageOrder = await admin.createShortageOrder();
    evidence.fixtures = {
      receive: {
        manifestId: receiveManifest.manifest.manifest_id,
        manifestNo: receiveManifest.manifest.manifest_no,
        ticketId: receiveTicket.ticket_id,
        ticketNo: receiveTicket.ticket_no,
      },
      outboundA: {
        orderId: orderA.orderId,
        orderNo: orderA.orderNo,
        taskId: orderA.taskId,
        ticketId: outboundTicketA.ticket_id,
        ticketNo: outboundTicketA.ticket_no,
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

    await ctx.runCase('M01', '登录、角色与首页工作卡', async () => {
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
        { name: RECEIVER, receive: true, outbound: false },
        { name: OUTBOUND, receive: false, outbound: true },
        { name: MANAGER, receive: true, outbound: true },
        { name: ADMIN, receive: true, outbound: true },
        { name: VIEWER, receive: false, outbound: false },
      ];
      for (const role of roles) {
        await h.login(role.name, PASSWORD);
        const page = await h.waitForPage('pages/home/index');
        const data = await page.data();
        h.equal(data.canReceive, role.receive, `${role.name} canReceive`);
        h.equal(data.canOutbound, role.outbound, `${role.name} canOutbound`);
        const receiveCards = await page.$$('.receive-card');
        const outboundCards = await page.$$('.outbound-card');
        h.equal(receiveCards.length, role.receive ? 1 : 0, `${role.name} 收货卡数量`);
        h.equal(outboundCards.length, role.outbound ? 1 : 0, `${role.name} 出库卡数量`);
        const functions = data.session?.user?.allowed_functions || [];
        if (Array.isArray(data.session?.user?.allowed_functions)) {
          h.equal(functions.includes('shipyard_receive'), role.receive, `${role.name} 功能位与收货卡一致`);
          h.equal(functions.includes('shipyard_outbound'), role.outbound, `${role.name} 功能位与出库卡一致`);
        }
        if (role.name === RECEIVER) await h.screenshot('m01-home-receiver');
        if (role.name === VIEWER) {
          await h.screenshot('m01-home-viewer');
          const empty = await page.$('.empty');
          h.assert(empty, 'VIEWER 首页应显示无权限空态');
          h.assert(String(await empty.text()).includes('暂无现场作业权限'), 'VIEWER 空态文案');
        }
      }
    });

    await ctx.runCase('M02', '收货汇总与 5 个分类 tab', async () => {
      await h.login(RECEIVER, PASSWORD);
      await h.openHomeCard('receive');
      await h.waitForData(
        (data) => data.manifests && data.summary && !data.loading && !data.summaryLoading,
        '收货页加载',
        20000,
      );
      const summary = await admin.get('/shipyard/inbound/summary?warehouse_id=1');
      let data = await h.data();
      h.equal(data.category, 'confirmed', '默认分类应为待收货');
      h.equal(
        Number(data.summary.pending_ticket_count),
        Number(summary.pending_ticket_count),
        '汇总未到票数应与 API 一致',
      );
      const manifests = await admin.get('/shipyard/inbound/manifests?warehouse_id=1');
      const tabs = [
        ['confirmed', '待收货', 'CONFIRMED'],
        ['partial', '部分到货', 'PARTIAL'],
        ['parsed', '待确认', 'PARSED'],
        ['closed', '已到齐', 'CLOSED'],
        ['void', '已作废', 'VOID'],
      ];
      for (const [key, label, status] of tabs) {
        await h.tapText('.category-tab', label);
        await h.waitForData((next) => next.category === key, `tab ${label}`);
        data = await h.data();
        const expected = (manifests.manifests || []).filter((item) => item.status === status);
        h.equal(data.visibleManifests.length, expected.length, `${label} 清单数量`);
        h.assert(
          data.visibleManifests.every((item) => item.status === status),
          `${label} 清单状态应一致`,
        );
        if (!expected.length) {
          const empty = await h.page.$('.empty');
          h.assert(empty, `${label} 空态节点存在`);
        }
      }
      await h.tapText('.category-tab', '待收货');
      await h.waitForData((next) => next.category === 'confirmed', '回到待收货');
      await h.screenshot('m02-receive-list');

      await h.mini.navigateBack();
      await h.waitForPage('pages/home/index');
      await h.openHomeCard('receive');
      await h.waitForData(
        (next) => next.manifests && next.summary && !next.loading && !next.summaryLoading,
        '刷新后收货页加载',
      );
      h.equal((await h.data()).category, 'confirmed', '刷新后仍默认待收货');
    });

    const targetManifestNo = evidence.fixtures.receive.manifestNo;
    await ctx.runCase('M03', '打开清单与票货任务列表', async () => {
      const manifests = await admin.get('/shipyard/inbound/manifests?warehouse_id=1');
      await h.tapText('.category-tab', '待收货');
      let card = await h.findCard(targetManifestNo);
      await h.tapElement(card);
      await h.waitForPage('pages/receive-tasks/index');
      await h.waitForData(
        (data) => data.selectedManifest
          && data.selectedManifest.manifest.manifest_no === targetManifestNo,
        '打开目标清单',
      );
      let data = await h.data();
      const ticket = data.selectedManifest.tickets.find((item) => item.ticket_no === RECEIVE_TICKET_NO);
      h.assert(ticket, '目标票货任务应出现');
      h.equal(ticket.status, 'PARTIAL', '目标票状态');
      h.equal(Number(ticket.declared_quantity), 12, '整票计划数量');
      h.equal(Number(ticket.received_quantity), 5, '已收数量');
      h.equal(String(ticket.remaining_quantity_text), '7', '剩余应收');
      const ticketCard = await h.findCard(RECEIVE_TICKET_NO);
      const action = await ctx.findButton(ticketCard, '继续补收货');
      h.assert(action, 'PARTIAL 票应有继续补收货入口');
      await h.screenshot('m03-ticket-list');

      await h.mini.navigateBack();
      await h.waitForPage('pages/receive/index');
      const closed = (manifests.manifests || []).find((item) => item.status === 'CLOSED');
      if (closed) {
        await h.tapText('.category-tab', '已到齐');
        await h.waitForData((next) => next.category === 'closed', '已到齐 tab');
        const closedCard = await h.findCard(closed.manifest_no);
        await h.tapElement(closedCard);
        await h.waitForPage('pages/receive-tasks/index');
        await h.waitForData(
          (next) => next.selectedManifest
            && next.selectedManifest.manifest.manifest_id === closed.manifest_id,
          '打开已到齐清单',
        );
        data = await h.data();
        h.assert(
          (data.selectedManifest.tickets || []).every((item) => item.can_receive === false),
          '已到齐清单票不应有可收货入口',
        );
        await h.mini.navigateBack();
        await h.waitForPage('pages/receive/index');
      }
      const voids = (manifests.manifests || []).filter((item) => item.status === 'VOID');
      await h.tapText('.category-tab', '已作废');
      await h.waitForData((next) => next.category === 'void', '已作废 tab');
      h.equal((await h.data()).visibleManifests.length, voids.length, '已作废清单数量');
      if (!voids.length) {
        h.assert(await h.page.$('.empty'), '已作废空态存在');
      }

      await h.tapText('.category-tab', '待收货');
      card = await h.findCard(targetManifestNo);
      await h.tapElement(card);
      await h.waitForPage('pages/receive-tasks/index');
      await h.waitForData(
        (next) => next.selectedManifest
          && next.selectedManifest.manifest.manifest_no === targetManifestNo,
        '回到目标清单',
      );
    });

    await ctx.runCase('M04', '缺件申报必填、超长校验与状态更新', async () => {
      let ticketCard = await h.findCard(RECEIVE_TICKET_NO);
      const shortageAction = await ticketCard.$('.shortage-action');
      h.assert(shortageAction, '缺件票应显示报送入口');
      await h.tapElement(shortageAction);
      await h.waitForData((data) => data.shortageVisible === true, '打开缺件报送');
      await sleep(500);
      const sheet = await h.page.$('.sheet');
      h.assert(sheet, '缺件报送表单存在');
      await ctx.clickTextUntil(
        '提交缺件报送',
        (data) => data.shortageError.includes('必填'),
        '缺件备注必填校验',
      );
      const textarea = await h.page.$('.sheet textarea');
      await textarea.input('x'.repeat(501));
      await sleep(300);
      let data = await h.data();
      if (String(data.shortageNote).length > 500) {
        await ctx.clickTextUntil(
          '提交缺件报送',
          (next) => next.shortageError.includes('最多'),
          '缺件备注超长校验',
        );
        evidence.warnings.push('缺件备注 501 字通过输入事件进入页面，由提交校验拦截。');
      } else {
        h.assert(String(data.shortageNote).length <= 500, '缺件备注输入长度应被限制');
        evidence.warnings.push('缺件备注输入框按 maxlength 将 501 字截断为 500 字。');
      }
      await textarea.input('F90 E2E：缺 7 件，已通知工厂补货');
      await h.waitForData(
        (next) => next.shortageNote === 'F90 E2E：缺 7 件，已通知工厂补货',
        '填写缺件备注',
      );
      await h.screenshot('m04-shortage-sheet');
      await ctx.clickTextUntil(
        '提交缺件报送',
        (next) => next.shortageVisible === false && next.shortageBusy === false,
        '缺件提交完成',
        15000,
      );
      const ticket = await admin.getTicket(receiveTicket.ticket_id);
      h.equal(ticket.shortage_status, 'REPORTED', '缺件状态应为 REPORTED');
      const audit = await h.waitUntil(async () => {
        const rows = await admin.auditEntries('SHIPYARD_SHORTAGE_UPDATED');
        return rows.find((row) => row.details?.ticket_id === receiveTicket.ticket_id
          && row.details?.note === 'F90 E2E：缺 7 件，已通知工厂补货') || null;
      }, '缺件审计', 20000);
      h.assert(audit, '缺件审计记录应存在');
      h.log('evidence', { case: 'M04', shortageStatus: ticket.shortage_status, auditId: audit.log_id });
      await h.waitForData(
        (next) => (next.selectedManifest?.tickets || []).some(
          (item) => item.ticket_id === receiveTicket.ticket_id
            && item.shortage_status === 'REPORTED',
        ),
        '缺件状态刷新到页面',
      );
    });

    await ctx.runCase('M05', '真实 OCR 拍吊牌、原图预览与错配拒绝', async () => {
      let ticketCard = await h.findCard(RECEIVE_TICKET_NO);
      const start = await ctx.findButton(ticketCard, '继续补收货');
      await h.tapElement(start);
      await h.waitForPage('pages/receive-work/index');
      await h.waitForData(
        (data) => data.selectedTicket
          && data.selectedTicket.ticket_id === receiveTicket.ticket_id,
        '进入收货工作台',
      );
      await h.useFixture(fixture('label-H9909-1-3.png'), 'f90-H9909-1-3.png');
      await h.clearModals();
      await h.clearToasts();
      let capture = await h.page.$('.workbench .button-secondary');
      await h.tapElement(capture);
      evidence.ocrCalls += 1;
      let data = await ctx.waitScans(1);
      const scan = data.scans[0];
      h.equal(scan.suffix, '1-3', 'OCR 托盘后缀');
      h.assert(scan.photo?.photo_id, '真实 photo_id 应存在');
      h.assert(scan.recognition?.recognition_id, '真实 recognition_id 应存在');
      evidence.fixtures.receive.firstRecognition = scan.recognition.recognition_id;
      h.log('evidence', {
        case: 'M05',
        suffix: scan.suffix,
        photoId: scan.photo.photo_id,
        recognitionId: scan.recognition.recognition_id,
        recognized: scan.recognized,
        palletProgressText: data.palletProgressText,
        nextSuffix: data.nextSuffix,
      });
      await h.screenshot('m05-scan-row');

      await h.clearPreviews();
      const photo = await h.page.$('.scan-row .scan-photo');
      h.assert(photo, '扫描行应有可查看照片');
      await h.tapElement(photo);
      const previews = await h.waitUntil(async () => {
        const rows = await h.previews();
        return rows.length ? rows : null;
      }, '原图预览');
      h.assert(previews[0].current, '预览应使用原图路径');

      await h.useFixture(fixture('label-H9909-mismatch.png'), 'f90-H9909-mismatch.png');
      await h.clearModals();
      capture = await h.page.$('.workbench .button-secondary');
      await h.tapElement(capture);
      evidence.ocrCalls += 1;
      const modal = await ctx.modalWait('吊牌未通过');
      h.assert(modal.content.includes('物料编码不一致'), '错配提示应指出物料编码不一致');
      const afterMismatch = await h.data();
      h.equal(afterMismatch.scans.length, 1, '错配照片不能计入扫描行');
      const ticket = await admin.getTicket(receiveTicket.ticket_id);
      h.equal(Number(ticket.received_quantity), 5, '错配不能改变已收数量');
      evidence.fixtures.receive.mismatchModal = modal.content;
      h.log('evidence', { case: 'M05 mismatch', modal });
      await h.screenshot('m05-after-mismatch');
    });

    await ctx.runCase('M06', '扫描行拆库位、换库位、取消与移除', async () => {
      let scanRow = await h.findText('.scan-row', '托盘 1-3');
      let move = await ctx.findButton(scanRow, '这托放别处');
      await h.tapElement(move);
      await h.waitForData((data) => data.binPickerVisible === true && data.binsLoading === false, '库位选择器');
      let data = await h.data();
      h.assert(data.bins.length >= 2, '至少需要两个可用库位');
      const firstPath = data.bins[0].location_path;
      const secondPath = data.bins[1].location_path;
      await h.screenshot('m06-bin-picker');
      let sheetItems = await h.page.$$('.sheet .sheet-item');
      await h.tapElement(sheetItems[0]);
      await h.waitForData(
        (next) => next.binPickerVisible === false
          && next.scans[0].bin_path === firstPath,
        '选择拆分库位',
      );

      scanRow = await h.findText('.scan-row', '托盘 1-3');
      move = await ctx.findButton(scanRow, '换库位');
      await h.tapElement(move);
      await h.waitForData((next) => next.binPickerVisible === true, '再次选择库位');
      sheetItems = await h.page.$$('.sheet .sheet-item');
      await h.tapElement(sheetItems[1]);
      await h.waitForData(
        (next) => next.binPickerVisible === false
          && next.scans[0].bin_path === secondPath,
        '更换拆分库位',
      );

      scanRow = await h.findText('.scan-row', '托盘 1-3');
      const cancelTarget = await ctx.findButton(scanRow, '取消');
      await h.tapElement(cancelTarget);
      await h.waitForData((next) => !next.scans[0].bin_path, '取消拆分库位');
      h.log('evidence', { case: 'M06', firstPath, secondPath });

      scanRow = await h.findText('.scan-row', '托盘 1-3');
      const remove = await ctx.findButton(scanRow, '移除');
      await h.tapElement(remove);
      await h.waitForData((next) => next.scans.length === 0, '移除扫描行');
      data = await h.data();
      h.equal(data.palletProgressText, '已登记 2 托', '移除后进度应恢复到票面已有 2 托');

      await h.useFixture(fixture('label-H9909-1-3.png'), 'f90-H9909-1-3.png');
      const capture = await h.page.$('.workbench .button-secondary');
      await h.tapElement(capture);
      evidence.ocrCalls += 1;
      data = await ctx.waitScans(1);
      h.equal(data.scans[0].suffix, '1-3', '移除后可重新识别同一托');
    });

    await ctx.runCase('M07', '数量差异必填与整票收货（含幂等重放）', async () => {
      let quantity = await h.page.$('.workbench .input');
      await quantity.input('6');
      await h.waitForData((data) => String(data.quantity) === '6', '填写少收数量');
      await h.clearModals();
      let confirm = await h.findText('button', '确认整票收货');
      await h.tapElement(confirm);
      const invalid = await ctx.modalWait('还不能提交收货');
      h.assert(invalid.content.includes('差异原因'), '少收时必须提示填写差异原因');
      h.equal((await admin.getTicket(receiveTicket.ticket_id)).status, 'PARTIAL', '校验失败不能入库');

      await quantity.input('7');
      await h.waitForData((data) => String(data.quantity) === '7', '填写实收数量');
      const state = await h.data();
      h.equal(state.differenceReason, '', '收满时无需差异原因');
      const submissionScope = `receipt-submit:${RECEIVER}:${receiveTicket.ticket_id}`;
      const submissionKey = `receipt-F90-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      await h.mini.callWxMethod(
        'setStorageSync',
        `shipyard:submission:${submissionScope}`,
        submissionKey,
      );
      const replayBody = buildReceiptConfirmation({
        idempotencyKey: submissionKey,
        quantity: 7,
        evidence: state.scans,
        differenceReason: '',
        deviceId: `wx-${RECEIVER}`,
        splits: splitGroups(state.scans, ''),
      });
      await h.clearModals();
      confirm = await h.findText('button', '确认整票收货');
      await h.tapElement(confirm);
      const success = await ctx.modalWait('收货已完成');
      h.assert(success.content.includes('实收 12.000 件'), '成功提示应显示累计实收 12 件');
      h.assert(success.content.includes('区域 '), '成功提示应显示收货区域');
      const ticket = await ctx.receiptByTicket(receiveTicket.ticket_id);
      h.equal(Number(ticket.received_quantity), 12, '整票累计已收');
      h.equal(Number(ticket.on_hand_quantity), 12, '整票在库');
      h.equal(ticket.status, 'IN_STOCK', '票状态');
      const manifest = await admin.getManifest(receiveManifest.manifest.manifest_id);
      h.equal(manifestStatus(manifest), 'CLOSED', '整票收货后入库清单状态');
      const replay = await receiverApi.raw(
        'POST',
        `/shipyard/inbound/tickets/${receiveTicket.ticket_id}/receipts`,
        { body: replayBody },
      );
      h.assert(
        [200, 201].includes(replay.status),
        `相同提交编号重试应成功，实际 HTTP ${replay.status} ${replay.text.slice(0, 200)}`,
      );
      h.equal((replay.data || {}).ticket?.status, 'IN_STOCK', '重放返回同一入库结果');
      const afterReplay = await admin.getTicket(receiveTicket.ticket_id);
      h.equal(Number(afterReplay.received_quantity), 12, '幂等重放不能重复累加');
      evidence.fixtures.receive.idempotencyKeyLength = submissionKey.length;
      evidence.fixtures.receive.idempotencyReplayStatus = replay.status;
      h.log('evidence', {
        case: 'M07',
        successModal: success.content,
        replayStatus: replay.status,
        receivedQuantity: afterReplay.received_quantity,
        manifestStatus: manifestStatus(manifest),
      });
      await h.waitForPage('pages/receive-tasks/index');
      await h.waitForData(
        (data) => data.selectedManifest
          && data.selectedManifest.tickets.some(
            (item) => item.ticket_id === receiveTicket.ticket_id && item.status === 'IN_STOCK',
          )
          && !data.loading,
        '收货成功返回票货任务并刷新',
      );
    });

    await ctx.runCase('M08', '收货后分类与审计核对', async () => {
      const audit = await h.waitUntil(async () => {
        const rows = await admin.auditEntries('SHIPYARD_TICKET_RECEIVED');
        return rows.find((row) => row.details?.ticket_id === receiveTicket.ticket_id
          && Number(row.details?.received_quantity) === 7) || null;
      }, '收货审计', 20000);
      h.assert(audit, '收货审计应记录本次 7 件');
      h.equal(audit.details.ticket_status, 'IN_STOCK', '审计票状态');
      h.equal(audit.details.manifest_status, 'CLOSED', '审计清单状态');
      h.assert(audit.details.tag_suffixes.includes('1-3'), '审计应包含本次托盘 1-3');
      await h.mini.navigateBack();
      await h.waitForPage('pages/receive/index');
      await h.tapText('.category-tab', '已到齐');
      await h.waitForData((data) => data.category === 'closed', '切到已到齐');
      await h.waitForData(
        (data) => data.manifests.some((item) => item.manifest_id === receiveManifest.manifest.manifest_id),
        '清单出现在已到齐',
      );
      const closedCard = await h.findCard(targetManifestNo);
      h.assert(closedCard, '已到齐列表应包含目标清单');
      await h.screenshot('m08-closed-list');
      h.log('evidence', {
        case: 'M08',
        auditId: audit.log_id,
        action: audit.action_type,
        manifestStatus: audit.details.manifest_status,
        tagSuffixes: audit.details.tag_suffixes,
      });
    });

    await ctx.runCase('M09', '出库单列表、筛选与任务信息', async () => {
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
      await h.screenshot('m09-outbound-list');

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

    await ctx.runCase('M10', '真实 OCR 两托核验与整票出库', async () => {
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
      await h.screenshot('m10-task-scans');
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
        case: 'M10',
        orderNo: orderA.orderNo,
        taskStatus: task.status,
        ticketStatus: ticket.status,
        onHand: ticket.on_hand_quantity,
        auditId: audit.log_id,
        tagSuffixes: audit.details.tag_suffixes,
      });
    });

    await ctx.runCase('M12', '整单装车与缺口提示', async () => {
      const shortageData = await admin.getOrder(shortageOrder.orderId);
      h.assert(Number(shortageData.summary?.shortage_line_count) > 0, '缺口夹具应有库存缺口');
      h.assert((shortageData.tasks || []).length === 0, '缺口夹具不应生成可出库任务');
      let shortageCard = await h.findCard(shortageOrder.orderNo);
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
      await h.screenshot('m12-shortage-order');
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
      h.log('evidence', { case: 'M12', orderStatus: order.order.status, auditId: audit.log_id });
      await h.screenshot('m12-loaded');
    });

    await ctx.runCase('M13', '登记签收、回单照片与重进可见', async () => {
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
      await h.screenshot('m13-handover-form');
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
        case: 'M13',
        handoverId: handover.handover_id,
        receivedBy: handover.received_by,
        hasPhoto: Boolean(handover.photo?.photo_id),
        auditId: audit.log_id,
      });
      await h.screenshot('m13-handover-record');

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
      h.log('evidence', { case: 'M13', reopened: true });
    });

    await ctx.runCase('M11', '主管逐托异常放行并确认出库', async () => {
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
      await h.screenshot('m11-exception-ready');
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
        case: 'M11',
        orderStatus: order.order.status,
        exceptionAudits: taskAudits.length,
        suffixReasons: taskAudits.map((row) => ({
          suffix: row.details.tag_suffix,
          reason: row.details.reason,
        })),
      });
    });

    await ctx.runCase('M14', '无权限角色无入口且直接路由被拒', async () => {
      await h.login(OUTBOUND, PASSWORD);
      const home = await h.waitForPage('pages/home/index');
      h.equal((await home.data()).canReceive, false, '出库员无收货入口');
      h.equal((await home.$$('.receive-card')).length, 0, '出库员首页无收货卡');
      await h.mini.navigateTo('/pages/receive/index');
      await h.waitForPage('pages/receive/index');
      const denied = await h.waitForData(
        (data) => data.loading === false && data.manifests.length === 0,
        '出库员直接进收货被拒',
        20000,
      );
      h.equal(denied.session.user.role, 'OUTBOUND', '仍为出库员会话');
      await h.screenshot('m14-direct-receive-denied');
      await h.mini.navigateBack();
      await h.waitForPage('pages/home/index');

      await h.login(RECEIVER, PASSWORD);
      await h.waitForPage('pages/home/index');
      h.equal((await h.data()).canOutbound, false, '收货员无出库入口');
      h.equal((await h.page.$$('.outbound-card')).length, 0, '收货员首页无出库卡');
      await h.mini.navigateTo('/pages/outbound/index');
      await h.waitForPage('pages/outbound/index');
      const deniedOutbound = await h.waitForData(
        (data) => data.loading === false && data.orders.length === 0,
        '收货员直接进出库被拒',
        20000,
      );
      h.equal(deniedOutbound.session.user.role, 'RECEIVER', '仍为收货员会话');
    });

    await ctx.runCase('M15', 'OCR 失败与网络失败本地化提示', async () => {
      await h.login(RECEIVER, PASSWORD);
      await h.openHomeCard('receive');
      await h.waitForData(
        (data) => data.manifests && data.manifests.length && !data.loading,
        '失败用例收货页',
      );
      const manifestCard = await h.findCard(FAILURE_MANIFEST_NO);
      await h.tapElement(manifestCard);
      await h.waitForPage('pages/receive-tasks/index');
      await h.waitForData(
        (data) => data.selectedManifest
          && data.selectedManifest.manifest.manifest_no === FAILURE_MANIFEST_NO,
        '失败用例清单',
      );
      const ticketCard = await h.findCard(FAILURE_TICKET_NO);
      const start = await ctx.findButton(ticketCard, '开始收货');
      await h.tapElement(start);
      await h.waitForPage('pages/receive-work/index');
      await h.waitForData(
        (data) => data.selectedTicket && data.selectedTicket.ticket_no === FAILURE_TICKET_NO,
        '失败用例工作台',
      );
      await h.useFixture(fixture('label-H9909-1-3.png'), 'f90-ocr-failure.png');
      await h.mini.mockWxMethod('uploadFile', function mockUploadFailure() {
        return {
          statusCode: 502,
          data: JSON.stringify({
            error: 'ocr_provider_error',
            message: 'OCR 服务暂不可用，请稍后重试',
          }),
        };
      });
      await h.clearModals();
      await h.clearToasts();
      const capture = await h.page.$('.workbench .button-secondary');
      await h.tapElement(capture);
      const modal = await ctx.modalWait('吊牌未通过');
      h.assert(modal.content.includes('OCR 服务暂不可用'), 'OCR 失败应显示可读中文');
      h.assert(!modal.content.includes('ocr_provider_error'), 'OCR 失败不能暴露 raw code');
      h.assert(!modal.content.includes('502'), 'OCR 失败不能暴露 HTTP 状态码');
      h.equal((await h.data()).scans.length, 0, 'OCR 失败不能计入扫描行');
      await h.screenshot('m15-ocr-failure');
      await h.mini.restoreWxMethod('uploadFile');

      await h.mini.reLaunch('/pages/home/index');
      await h.waitForPage('pages/home/index');
      await h.mini.mockWxMethod('request', function mockServiceFailure() {
        return {
          statusCode: 503,
          data: {
            error: 'service_unavailable',
            message: '服务暂不可用，请稍后重试',
          },
          errMsg: 'request:ok',
        };
      });
      await h.clearToasts();
      await h.openHomeCard('receive');
      const toasts = await h.waitUntil(async () => {
        const rows = await h.toasts();
        return rows.some((item) => item.title === '服务暂不可用，请稍后重试') ? rows : null;
      }, '接口失败 toast');
      h.assert(
        toasts.some((item) => item.title === '服务暂不可用，请稍后重试'),
        '接口失败应为可读中文',
      );
      const fallback = await h.waitForData(
        (data) => data.summaryUnavailable === true && data.loading === false,
        '汇总失败降级',
        20000,
      );
      h.equal(fallback.summaryUnavailable, true, '汇总失败显示降级');
      h.assert(await h.page.$('.summary-fallback-text'), '汇总降级文案存在');
      evidence.warnings.push('M15 接口失败通过 mock wx.request 返回 503 触发，提示为“服务暂不可用，请稍后重试”，列表显示汇总降级。');
      await h.screenshot('m15-network-fallback');
      await h.mini.restoreWxMethod('request');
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
    const fs = require('node:fs');
    const summaryPath = path.resolve(__dirname, '../../docs/evidence/90/90-run.json');
    fs.writeFileSync(summaryPath, `${JSON.stringify(evidence, null, 2)}\n`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

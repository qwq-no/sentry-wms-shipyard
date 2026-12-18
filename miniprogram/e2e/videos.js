'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { ApiClient, sleep } = require('./lib/api');
const { Harness } = require('./lib/harness');

const FIXTURES = path.resolve(__dirname, 'fixtures');
const VIDEO_DIR = path.resolve(__dirname, '../../.run/demo-videos');
const EVIDENCE_DIR = path.resolve(__dirname, '../../docs/evidence/90');
const REGION = (process.env.F90_VIDEO_REGION || '1100,160,340,740')
  .split(',')
  .map((value) => Number(value.trim()));
const RECEIVE_TICKET_NO = 'SY-20261209-4E33A37AA897';
const OUTBOUND_A_TICKET_NO = 'SY-20261211-0F8077A0E811';
const OUTBOUND_B_TICKET_NO = 'SY-20261211-0EE9CC0D00FD';
const RECEIVER = 'demo_shipyard_receiver';
const OUTBOUND = 'demo_shipyard_outbound';
const MANAGER = 'demo_shipyard_manager';
const ADMIN = 'demo_shipyard_admin';
const PASSWORD = process.env.F90_DEMO_PASSWORD || 'ShipyardDemo2026!';
const API_BASE = process.env.F90_API_BASE || 'http://127.0.0.1:5000/api';

function fixture(name) {
  return path.join(FIXTURES, name);
}

function readDuration(filePath) {
  try {
    const output = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
      { encoding: 'utf8' },
    ).trim();
    return Number(output) || null;
  } catch {
    return null;
  }
}

async function ticketByNo(api, status, ticketNo) {
  const data = await api.listTickets(status);
  const ticket = (data.items || []).find((item) => item.ticket_no === ticketNo);
  if (!ticket) throw new Error(`没有找到 ${status} 票 ${ticketNo}`);
  return ticket;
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

async function main() {
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const h = await new Harness({
    evidenceDir: path.join(EVIDENCE_DIR, 'video-evidence'),
    logFile: path.resolve(__dirname, '../../.run/f90-videos.jsonl'),
  }).connect();
  const api = new ApiClient({ baseUrl: API_BASE });
  await api.login(ADMIN, PASSWORD);
  const videos = [];

  async function clickTextUntil(text, predicate, label, timeoutMs = 15000) {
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

  async function captureWithRetry(selector, beforeCount, label) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const button = await h.page.$(selector);
      if (!button) throw new Error(`找不到拍摄按钮 ${selector}`);
      await h.tapElement(button);
      const started = Date.now();
      const missDeadline = started + 5000;
      const deadline = started + 45000;
      let sawBusy = false;
      while (Date.now() < deadline) {
        const data = await h.data();
        if ((data.scans || []).length > beforeCount) return data;
        if (data.busy) sawBusy = true;
        if (!data.busy && !sawBusy && Date.now() > missDeadline) break;
        await sleep(300);
      }
    }
    throw new Error(`拍摄识别超时：${label}`);
  }

  async function confirmOutboundAndWait(orderId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const button = await h.findText('button', '确认整票已出库');
      await h.tapElement(button);
      try {
        await h.waitForPage('pages/outbound/index', 5000);
        await h.waitForData(
          (next) => next.selectedOrder
            && next.selectedOrder.order.outbound_order_id === orderId
            && next.selectedOrder.order.status === 'OUTBOUND',
          '整票出库完成',
          20000,
        );
        return;
      } catch {
        const data = await h.data();
        if (!(data.task && data.task.status === 'PENDING' && !data.busy)) throw new Error('确认出库后页面状态异常');
      }
    }
    throw new Error('确认整票出库点击未生效');
  }

  async function resetToLogin() {
    await h.clearSession();
    await h.mini.reLaunch('/pages/login/index');
    await h.waitForPage('pages/login/index');
  }

  function startRecording(name) {
    const file = path.join(VIDEO_DIR, `${name}.mp4`);
    const args = [
      '-y',
      '-loglevel', 'error',
      '-f', 'gdigrab',
      '-framerate', '15',
      '-draw_mouse', '0',
      '-offset_x', String(REGION[0]),
      '-offset_y', String(REGION[1]),
      '-video_size', `${REGION[2]}x${REGION[3]}`,
      '-i', 'desktop',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      file,
    ];
    const proc = spawn(process.env.F90_FFMPEG || 'ffmpeg', args, {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return { file, name, proc };
  }

  async function stopRecording(recording) {
    await sleep(1500);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { recording.proc.kill(); } catch { /* noop */ }
          reject(new Error(`ffmpeg 停止超时: ${recording.name}`));
        }
      }, 15000);
      recording.proc.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code && code !== 0) reject(new Error(`ffmpeg 退出码 ${code}: ${recording.name}`));
        else resolve();
      });
      recording.proc.stdin.write('q');
      recording.proc.stdin.end();
    });
    if (!fs.existsSync(recording.file)) {
      throw new Error(`视频未生成: ${recording.file}`);
    }
    const stat = fs.statSync(recording.file);
    const duration = readDuration(recording.file);
    const entry = {
      name: recording.name,
      file: path.basename(recording.file),
      bytes: stat.size,
      durationSeconds: duration ? Math.round(duration * 10) / 10 : null,
    };
    videos.push(entry);
    h.log('video', entry);
    if (stat.size <= 10000) throw new Error(`视频文件过小: ${recording.file}`);
    return entry;
  }

  async function record(name, fn) {
    await resetToLogin();
    await sleep(1200);
    const recording = startRecording(name);
    await sleep(1500);
    try {
      await fn();
    } catch (error) {
      await stopRecording(recording).catch(() => {});
      throw error;
    }
    await stopRecording(recording);
  }

  try {
    const receiveTicket = await ticketByNo(api, 'PARTIAL', RECEIVE_TICKET_NO);
    const receiveManifest = await findManifestForTicket(api, receiveTicket.ticket_id);
    const outboundTicketA = await ticketByNo(api, 'IN_STOCK', OUTBOUND_A_TICKET_NO);
    const outboundTicketB = await ticketByNo(api, 'IN_STOCK', OUTBOUND_B_TICKET_NO);
    const orderA = await api.createOutboundOrderForTicket(outboundTicketA.ticket_id);
    const orderB = await api.createOutboundOrderForTicket(outboundTicketB.ticket_id);
    h.log('fixtures', {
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
        ticketNo: outboundTicketA.ticket_no,
      },
      outboundB: {
        orderId: orderB.orderId,
        orderNo: orderB.orderNo,
        taskId: orderB.taskId,
        ticketNo: outboundTicketB.ticket_no,
      },
    });

    await record('05-receiver-收货', async () => {
      await h.login(RECEIVER, PASSWORD);
      await sleep(1200);
      await h.openHomeCard('receive');
      await h.waitForData(
        (data) => data.manifests && data.summary && !data.loading,
        '收货清单',
        20000,
      );
      await sleep(1200);
      await h.tapText('.category-tab', '部分到货');
      await sleep(900);
      await h.tapText('.category-tab', '已到齐');
      await sleep(900);
      await h.tapText('.category-tab', '待收货');
      await sleep(900);
      const manifestCard = await h.findCard(receiveManifest.manifest.manifest_no);
      await h.tapElement(manifestCard);
      await h.waitForData(
        (data) => data.selectedManifest
          && data.selectedManifest.manifest.manifest_id === receiveManifest.manifest.manifest_id,
        '打开清单',
      );
      await sleep(1000);
      const ticketCard = await h.findCard(RECEIVE_TICKET_NO);
      const start = await h.findTextIn(ticketCard, 'button', '继续补收货');
      await h.tapElement(start);
      await h.waitForData(
        (data) => data.selectedTicket && data.selectedTicket.ticket_no === RECEIVE_TICKET_NO,
        '进入收货工作台',
      );
      await sleep(1200);
      await h.useFixture(fixture('label-H9909-1-3.png'), 'f90-video-H9909-1-3.png');
      const dataBefore = await h.data();
      const dataWithScan = await captureWithRetry(
        '.workbench .button-secondary',
        dataBefore.scans.length,
        '视频收货吊牌识别',
      );
      h.equal(dataWithScan.scans[0].suffix, '1-3', '视频收货托盘后缀');
      await sleep(1800);
      await h.scrollTo(650);
      await sleep(1200);
      await h.scrollTo(0);
      await sleep(500);
      await clickTextUntil(
        '确认整票收货',
        (data) => !data.selectedTicket && !data.loading,
        '视频收货完成',
        30000,
      );
      await h.waitUntil(async () => {
        const modals = await h.modals();
        return modals.some((item) => item.title === '收货已完成');
      }, '视频收货完成提示', 10000);
      await sleep(1000);
      await sleep(800);
      await h.tapText('.category-tab', '已到齐');
      await h.waitForData((data) => data.category === 'closed', '视频切换到已到齐');
      await h.waitForData(
        (data) => data.manifests.some(
          (item) => item.manifest_id === receiveManifest.manifest.manifest_id,
        ),
        '目标清单进入已到齐',
      );
      await sleep(2000);
    });

    await record('06-outbound-整票出库-装车-签收', async () => {
      await h.login(OUTBOUND, PASSWORD);
      await sleep(1200);
      await h.openHomeCard('outbound');
      await h.waitForData(
        (data) => Array.isArray(data.orders) && data.orders.length && !data.loading,
        '出库单列表',
        20000,
      );
      await sleep(1000);
      const orderCard = await h.findCard(orderA.orderNo);
      await h.tapElement(orderCard);
      await h.waitForData(
        (data) => data.selectedOrder
          && data.selectedOrder.order.outbound_order_id === orderA.orderId,
        '打开出库单',
      );
      await sleep(1000);
      await h.tapText('.filter', '已完成');
      await sleep(800);
      await h.tapText('.filter', '全部');
      await sleep(800);
      await h.tapText('.filter', '待出库');
      await sleep(1000);
      const taskCard = await h.findText('.task-card', outboundTicketA.ticket_no);
      const open = await h.findTextIn(taskCard, 'button', '开始整票出库');
      await h.tapElement(open);
      await h.waitForPage('pages/outbound/task');
      let data = await h.waitForData(
        (next) => next.task && next.task.task_id === orderA.taskId && !next.busy,
        '出库任务',
        20000,
      );
      await sleep(1200);
      for (const [suffix, file, sandbox] of [
        ['1-1', 'label-H415E5CF-1-1.png', 'f90-video-H415E5CF-1-1.png'],
        ['1-2', 'label-H415E5CF-1-2.png', 'f90-video-H415E5CF-1-2.png'],
      ]) {
        await h.useFixture(fixture(file), sandbox);
        const before = data.scans.length;
        data = await captureWithRetry(
          '.button-secondary',
          before,
          `视频出库 OCR ${suffix}`,
        );
        h.assert(data.scans.some((item) => item.suffix === suffix), `视频出库识别 ${suffix}`);
        await sleep(1200);
      }
      await h.scrollTo(520);
      await sleep(1200);
      await h.scrollTo(0);
      await sleep(500);
      await confirmOutboundAndWait(orderA.orderId);
      await sleep(1200);
      await h.queueModal({ confirm: true, content: 'F90 演示整单装车' });
      await clickTextUntil(
        '确认整单装车',
        (next) => next.selectedOrder
          && next.selectedOrder.order.status === 'LOADED',
        '视频整单装车',
        20000,
      );
      await sleep(1200);
      await clickTextUntil(
        '登记签收',
        (next) => next.handoverVisible === true,
        '视频签到表单',
      );
      const nameInput = await h.page.$('.handover-sheet input');
      const noteInput = await h.page.$('.handover-sheet textarea');
      await nameInput.input('外场收货人-李四');
      await noteInput.input('F90 演示签收');
      await sleep(800);
      await clickTextUntil(
        '提交签收',
        (next) => next.handoverVisible === false && next.handoverBusy === false,
        '视频签收完成',
        20000,
      );
      await h.waitUntil(async () => {
        const detail = await api.getOrder(orderA.orderId);
        return (detail.handovers || []).some((item) => item.received_by === '外场收货人-李四');
      }, '视频签收记录', 20000);
      await sleep(1500);
      await h.scrollTo(450);
      await sleep(1800);
    });

    await record('07-manager-异常放行', async () => {
      await h.login(MANAGER, PASSWORD);
      await sleep(1200);
      await h.openHomeCard('outbound');
      await h.waitForData(
        (data) => Array.isArray(data.orders) && data.orders.length && !data.loading,
        '主管出库单',
        20000,
      );
      await sleep(1000);
      const orderCard = await h.findCard(orderB.orderNo);
      await h.tapElement(orderCard);
      await h.waitForData(
        (data) => data.selectedOrder
          && data.selectedOrder.order.outbound_order_id === orderB.orderId,
        '主管打开出库单',
      );
      await sleep(1000);
      const taskCard = await h.findText('.task-card', outboundTicketB.ticket_no);
      const open = await h.findTextIn(taskCard, 'button', '开始整票出库');
      await h.tapElement(open);
      await h.waitForPage('pages/outbound/task');
      let data = await h.waitForData(
        (next) => next.task && next.task.task_id === orderB.taskId && !next.busy,
        '主管异常任务',
        20000,
      );
      await sleep(1000);
      for (const suffix of data.task.expected_tag_suffixes) {
        await h.useFixture(fixture('acceptance-DN-559368D6.png'), 'f90-video-exception.png');
        await h.queueModal({ confirm: true, content: 'F90 演示：吊牌破损，按异常放行' });
        await clickTextUntil(
          '吊牌缺失/破损',
          (next) => (next.exceptions || []).some(
            (item) => item.suffix === suffix && item.ready && item.photo_count === 3,
          ),
          `视频异常放行 ${suffix}`,
          20000,
        );
        await sleep(1200);
      }
      await h.scrollTo(900);
      await sleep(1800);
      await h.scrollTo(0);
      await sleep(500);
      await confirmOutboundAndWait(orderB.orderId);
      await sleep(1000);
      await h.queueModal({ confirm: true, content: 'F90 演示：异常放行后装车' });
      await clickTextUntil(
        '确认整单装车',
        (next) => next.selectedOrder
          && next.selectedOrder.order.status === 'LOADED',
        '视频异常单装车',
        20000,
      );
      await sleep(2000);
    });

    await h.assertNoUncaught();
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '90-videos.json'),
      `${JSON.stringify({
        status: 'PASS',
        recordedAt: new Date().toISOString(),
        region: REGION,
        videos,
      }, null, 2)}\n`,
    );
  } catch (error) {
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '90-videos.json'),
      `${JSON.stringify({
        status: 'FAIL',
        error: error.message,
        videos,
      }, null, 2)}\n`,
    );
    throw error;
  } finally {
    await h.disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

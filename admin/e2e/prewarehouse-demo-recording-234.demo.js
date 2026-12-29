import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import {
  PRE,
  WAREHOUSE_ID,
  rawOk,
  rawStatus,
  listStock,
  specOf,
  findOrderBySource,
  getOrder,
  openOutboundDetail,
} from './prewarehouse-full-chain.helpers.js';
import {
  FIXTURES,
  PNG_MIME,
  XLSX_MIME,
  readFixture,
} from './prewarehouse-fixtures.js';
import {
  BEAT,
  pause,
  demoGoto,
  showCard,
  demoClick,
  demoFill,
  closeTopDialog,
  loginState,
  applySession,
} from './prewarehouse-demo-record.helpers.js';
import {
  DEMO234,
  buildOutbound234Xlsx,
  buildDaily234Xlsx,
  makeDemo234Batch,
} from './prewarehouse-demo-234.fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const RUN_DIR = path.join(REPO_ROOT, '.run/e2e-full-chain/234');
const BATCH_FILE = path.join(RUN_DIR, 'batch.json');
const META_DIR = path.join(RUN_DIR, 'meta');
const VIDEO_DIR = path.join(REPO_ROOT, '.run/playwright-demo-234/videos');
const SHOT_DIR = path.join(REPO_ROOT, '.run/playwright-demo-234/screenshots');
const RAW_VIDEO_DIR = path.join(REPO_ROOT, '.run/playwright-demo-234/raw');

const FAST = process.env.F228_DEBUG_FAST === '1';

test.describe.configure({ mode: 'serial' });

function ensureDirs() {
  for (const dir of [RUN_DIR, META_DIR, VIDEO_DIR, SHOT_DIR, RAW_VIDEO_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readBatch() {
  return JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
}

function writeBatch(batch) {
  fs.writeFileSync(BATCH_FILE, `${JSON.stringify(batch, null, 2)}\n`);
}

async function takeShot(page, name) {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const target = path.join(SHOT_DIR, name);
  await page.screenshot({ path: target, fullPage: false });
  return target;
}

async function open234Page(browser) {
  ensureDirs();
  const context = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL || 'http://127.0.0.1:8090',
    viewport: { width: 1600, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    recordVideo: { dir: RAW_VIDEO_DIR, size: { width: 1600, height: 900 } },
  });
  await context.addInitScript((warehouseId) => {
    try {
      window.sessionStorage.setItem('sentry_warehouse_id', String(warehouseId));
    } catch {
      // about:blank has no storage; the script runs again on the real page.
    }
  }, WAREHOUSE_ID);
  const page = await context.newPage();
  return { context, page };
}

async function finish234Chapter({
  context, page, number, title, file, startedAt, batch, accounts, notes,
}) {
  const video = page.video();
  await context.close();
  const target = path.join(VIDEO_DIR, file);
  if (video) await video.saveAs(target);
  const endedAt = Date.now();
  const meta = {
    number,
    title,
    file,
    started_at: new Date(startedAt).toISOString(),
    ended_at: new Date(endedAt).toISOString(),
    duration_ms: endedAt - startedAt,
    size_bytes: fs.existsSync(target) ? fs.statSync(target).size : 0,
    dataset: 'DEMO-QD / warehouse_id=3 (same data for recording, mini-program screenshots and manual)',
    accounts,
    notes,
    debug_fast: FAST,
  };
  fs.writeFileSync(path.join(META_DIR, `chapter-${number}.json`), `${JSON.stringify(meta, null, 2)}\n`);
  if (batch) {
    batch.steps.push({ name: `chapter-${number}-done`, at: new Date().toISOString() });
    writeBatch(batch);
  }
  return meta;
}

async function confirmWholePallet(api, orderId, line) {
  const photo = await rawStatus(
    await api.rawUpload(`${PRE}/outbound-orders/${orderId}/label-photos`, {
      file: {
        name: `出库吊牌-${line.pallet_no}.png`,
        mimeType: PNG_MIME,
        buffer: readFixture(FIXTURES.labelImage),
      },
    }),
    201,
    `上传整托吊牌 ${line.pallet_no}`,
  );
  const photoId = photo.photo_id || photo.photo?.photo_id;
  expect(photoId).toBeTruthy();
  const candidates = await rawOk(
    await api.rawGet(`${PRE}/outbound-orders/${orderId}/lines/${line.line_id}/candidates`),
    `读取整托候选 ${line.pallet_no}`,
  );
  expect(candidates.mode, `${line.pallet_no} 应为整托 PALLET 候选`).toBe('PALLET');
  expect(candidates.object_id).toBeTruthy();
  const confirmed = await rawStatus(
    await api.rawPost(`${PRE}/outbound-orders/${orderId}/lines/${line.line_id}/confirmations`, {
      client_request_id: `QD-CK-${String(orderId).slice(0, 8)}-${Date.now()}`,
      label_photo_ids: [photoId],
      mode: 'PALLET',
    }),
    201,
    `整托确认出库 ${line.pallet_no}`,
  );
  return { photoId, candidates, confirmed };
}

async function openOutboundBySource(page, sourceNo) {
  const row = page.locator('.data-table tbody tr').filter({ hasText: sourceNo }).first();
  await expect(row, `出库单列表应显示来源单号 ${sourceNo}`).toBeVisible({ timeout: 20_000 });
  await demoClick(page, row.getByRole('button', { name: '查看详情', exact: true }), { after: 1300 });
  const detail = page.getByTestId('prewarehouse-outbound-detail');
  await expect(detail).toBeVisible();
  return detail;
}

async function waitLogistics(api, orderId, expected) {
  await expect.poll(async () => (await getOrder(api, orderId)).logistics_status, { timeout: 20_000 })
    .toBe(expected);
}

test('F234-01 打开即有数据 + 日需表导入/列筛选/浮窗', async ({ browser }) => {
  test.setTimeout(600_000);
  const startedAt = Date.now();
  const batch = readBatch();
  const { context, page } = await open234Page(browser);
  const api = await createApi('admin');
  try {
    const state = await loginState('admin');
    await applySession(context, state);

    await demoGoto(page, '/shipyard-prewarehouse/home');
    await expect(page.getByTestId('topbar-warehouse-fixed')).toContainText('启东前置仓');
    await showCard(page, {
      eyebrow: 'F234 · 短版演示',
      title: '启东前置仓 · 日常作业演示',
      lines: [
        '打开即登录启东前置仓，页面直接展示当前仓库真实数据',
        '今天演示：日需表 → 出库文件导入 → 物流签收 → 签收前撤回 → 其余页面',
      ],
      hold: 3200,
    });
    await expect(page.locator('.prewarehouse-home-metric').first()).toBeVisible({ timeout: 20_000 });
    await pause(page, 2600);
    await takeShot(page, '01-home-ready.png');

    await demoGoto(page, '/shipyard-prewarehouse/daily-needs');
    await expect(page.getByTestId('daily-needs-page')).toBeVisible();
    await expect(page.getByTestId('daily-needs-table')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.daily-needs-table tbody tr').first()).toBeVisible();
    await pause(page, 3000);
    await takeShot(page, '01-daily-needs-8-columns.png');

    await demoClick(page, page.getByTestId('daily-needs-filter-status-button'), { after: 600 });
    await demoClick(page, page.getByTestId('daily-needs-filter-status-option-APPROVED'), {
      before: 500,
      after: 1000,
    });
    await page.keyboard.press('Escape');
    await demoClick(page, page.getByTestId('daily-needs-filter-ship-no-button'), {
      before: 500,
      after: 700,
    });
    await demoClick(page, page.getByTestId('daily-needs-filter-ship-no-option-H1405'), {
      before: 500,
      after: 1300,
    });
    await expect(page.locator('.daily-needs-table tbody tr')).toHaveCount(2, { timeout: 20_000 });
    await pause(page, 2800);
    await takeShot(page, '01-daily-needs-column-filter.png');

    await demoClick(page, page.getByTestId('daily-needs-filter-clear'), { after: 1300 });
    await expect(page.locator('.daily-needs-table tbody tr').first()).toBeVisible();

    await showCard(page, {
      eyebrow: '日需表 · 文件导入（主路径）',
      title: '导入日需表 Excel',
      lines: [
        '上传合成样表：只处理可见工作表，结果区显示新增/更新/未变',
        '匹配不到启用资料的配送员进入 warnings，需人工处理',
      ],
      hold: 3000,
    });
    await page.getByTestId('daily-needs-import-file').setInputFiles({
      name: DEMO234.dailyFile,
      mimeType: XLSX_MIME,
      buffer: buildDaily234Xlsx(),
    });
    const result = page.getByTestId('daily-needs-import-result');
    await expect(result).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('daily-needs-import-warnings')).toBeVisible({ timeout: 20_000 });
    await pause(page, 3200);
    await takeShot(page, '01-daily-needs-import-result.png');

    const newRow = page.locator('.daily-needs-table tbody tr').filter({ hasText: 'D20FP140148' }).first();
    await expect(newRow).toBeVisible({ timeout: 20_000 });
    await demoClick(page, newRow.getByRole('button', { name: '编辑/申请' }), { after: 1500 });
    await expect(page.getByRole('dialog').last()).toBeVisible();
    await pause(page, 3000);
    await takeShot(page, '01-daily-needs-edit-modal.png');
    await closeTopDialog(page);

    await showCard(page, {
      eyebrow: '01 本章结果',
      title: '日需表：打开即有数据 · 列筛选 · 文件导入',
      lines: ['8 列精简主表，查看 / 编辑 / 申请在浮窗完成；数量去尾零'],
      hold: 2800,
    });

    await finish234Chapter({
      context,
      page,
      number: '01',
      title: '打开即有数据 + 日需表导入/列筛选/浮窗',
      file: '01-open-data-daily-needs.webm',
      startedAt,
      batch,
      accounts: ['demo_shipyard_admin'],
      notes: 'Home metrics, daily-needs 8-column list, multi-select column filters, daily xlsx import (2 rows, 1 warning), edit/apply modal; all read/real UI.',
    });
  } finally {
    await api.dispose().catch(() => {});
  }
});

test('F234-02 出库：导入出库需求 Excel → 预览 → 确认 → 装车/发运/交接/签收', async ({ browser }) => {
  test.setTimeout(600_000);
  const startedAt = Date.now();
  const batch = readBatch();
  const { context, page } = await open234Page(browser);
  const api = await createApi('admin');
  try {
    const state = await loginState('admin');
    await applySession(context, state);

    await demoGoto(page, '/shipyard-prewarehouse/outbound');
    await expect(page.getByTestId('prewarehouse-outbound-page')).toBeVisible();
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await showCard(page, {
      eyebrow: '02 / 04',
      title: '出库：导入出库需求 Excel 为主入口',
      lines: [
        '页头主按钮就是文件导入；手工建单只作为异常补录的次级入口',
        '上传 → 逐行预览 → 确认生成待出库单 → 详情办理物流',
      ],
      hold: 3000,
    });
    await expect(page.getByTestId('prewarehouse-outbound-imports-toggle')).toContainText('导入出库需求 Excel');
    await expect(page.getByTestId('prewarehouse-outbound-import-hint')).toBeVisible();
    await pause(page, 2600);
    await takeShot(page, '02-outbound-primary-entry.png');

    await demoClick(page, page.getByTestId('prewarehouse-outbound-imports-toggle'), { after: 1400 });
    const panel = page.getByTestId('prewarehouse-outbound-imports');
    await expect(panel).toBeVisible();
    await pause(page, 1100);
    await takeShot(page, '02-outbound-import-panel.png');

    await panel.locator('input[type=file]').setInputFiles({
      name: DEMO234.outboundFile,
      mimeType: XLSX_MIME,
      buffer: buildOutbound234Xlsx({
        sourceDocumentNo: DEMO234.outboundSourceNo,
        lines: DEMO234.outboundLines,
      }),
    });
    await expect(panel.getByTestId('prewarehouse-outbound-import-selected-file'))
      .toContainText(DEMO234.outboundFile);
    await pause(page, 1300);
    await demoClick(page, panel.getByTestId('prewarehouse-outbound-import-upload-button'), {
      after: 1400,
    });
    const preview = panel.getByTestId('prewarehouse-outbound-import-preview');
    await expect(preview).toBeVisible({ timeout: 30_000 });
    await expect(preview.getByTestId('prewarehouse-outbound-import-row')).toHaveCount(1);
    await pause(page, 3200);
    await takeShot(page, '02-outbound-import-preview.png');

    await demoClick(page, preview.getByTestId('prewarehouse-outbound-import-confirm-button'), {
      after: 900,
    });
    const confirmDialog = page.getByRole('dialog').last();
    await expect(confirmDialog.getByTestId('prewarehouse-outbound-import-confirm-dialog')).toBeVisible();
    await pause(page, 2400);
    await takeShot(page, '02-outbound-import-confirm-dialog.png');
    await demoClick(
      page,
      confirmDialog.getByRole('button', { name: '确认导入', exact: true }).last(),
      { after: 1300 },
    );
    // Confirming the import auto-opens the created order detail (onConfirmed),
    // so wait for that modal instead of clicking behind its overlay.
    const detail = page.getByTestId('prewarehouse-outbound-detail');
    await expect(detail).toBeVisible({ timeout: 30_000 });
    await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('待出库');
    await pause(page, 2600);
    await takeShot(page, '02-outbound-order-pending.png');

    const found = await findOrderBySource(api, WAREHOUSE_ID, DEMO234.outboundSourceNo);
    expect(found.status).toBe('PENDING');
    expect(found.origin_type).toBe('PICKUP');
    const orderId = found.order_id;
    batch.orders.main = {
      order_id: orderId,
      source_document_no: DEMO234.outboundSourceNo,
      status: found.status,
      origin_type: found.origin_type,
    };
    writeBatch(batch);

    await closeTopDialog(page);
    const openOrderButton = panel.getByTestId('prewarehouse-outbound-import-preview-order');
    await expect(openOrderButton).toBeVisible({ timeout: 20_000 });
    await pause(page, 3000);
    await takeShot(page, '02-outbound-import-confirmed.png');
    await demoClick(page, openOrderButton, { after: 1400 });
    await expect(detail).toBeVisible({ timeout: 20_000 });
    await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('待出库');
    await pause(page, 2400);
    await takeShot(page, '02-outbound-order-detail.png');

    await showCard(page, {
      eyebrow: '数据准备（真实 API 前置）',
      title: '现场整托确认出库',
      lines: [
        '整托确认由现场小程序/真实 API 完成；管理端办理装车、发运、交接、签收',
        '按整托 PALLET 确认，随后回到网页详情继续办理',
      ],
      hold: 3000,
    });
    const beforeConfirm = await getOrder(api, orderId);
    for (const line of beforeConfirm.lines) {
      await confirmWholePallet(api, orderId, line);
    }
    const afterConfirm = await getOrder(api, orderId);
    expect(afterConfirm.status).toBe('COMPLETED');
    batch.steps.push({ name: 'main-order-confirmed-via-api', at: new Date().toISOString() });
    writeBatch(batch);

    await page.reload();
    await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 30_000 });
    await pause(page, BEAT.load);
    const confirmedDetail = await openOutboundDetail(page, orderId);
    await expect(confirmedDetail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已出库');
    await pause(page, 2400);
    await takeShot(page, '02-outbound-order-confirmed.png');

    await demoClick(page, confirmedDetail.getByTestId('prewarehouse-outbound-load-open'));
    await demoFill(
      page,
      page.locator('#prewarehouse-outbound-loading-action-input'),
      '整托装车完成，驾驶员 王海',
      { charDelay: 40 },
    );
    await pause(page, 1500);
    await demoClick(page, page.getByTestId('prewarehouse-outbound-loading-action-submit'), { after: 1300 });
    await waitLogistics(api, orderId, 'LOADED');
    await pause(page, 3200);
    await takeShot(page, '02-outbound-loaded.png');

    await demoClick(page, confirmedDetail.getByTestId('prewarehouse-outbound-shipment-create-open'));
    await demoFill(
      page,
      page.locator('#prewarehouse-outbound-logistics-notes'),
      '发运：承运 苏F·D2615，驾驶员 王海',
      { charDelay: 38 },
    );
    await pause(page, 1400);
    await demoClick(page, page.getByTestId('prewarehouse-outbound-logistics-action-submit'), { after: 1300 });
    await waitLogistics(api, orderId, 'SHIPPED');
    await pause(page, 2600);
    await takeShot(page, '02-outbound-shipped.png');

    await demoClick(page, confirmedDetail.getByTestId('prewarehouse-outbound-handover-create-open'));
    await demoFill(
      page,
      page.locator('#prewarehouse-outbound-logistics-counterparty'),
      '恒泰物流 王海',
      { charDelay: 40 },
    );
    await demoFill(
      page,
      page.locator('#prewarehouse-outbound-logistics-notes'),
      '交接：整托交接完成',
      { charDelay: 40 },
    );
    await pause(page, 1300);
    await demoClick(page, page.getByTestId('prewarehouse-outbound-logistics-action-submit'), { after: 1300 });
    await waitLogistics(api, orderId, 'HANDED_OVER');
    await pause(page, 2600);
    await takeShot(page, '02-outbound-handed-over.png');

    await demoClick(page, confirmedDetail.getByTestId('prewarehouse-outbound-signoff-create-open'));
    await demoFill(
      page,
      page.locator('#prewarehouse-outbound-logistics-counterparty'),
      '船装部 顾晓东',
      { charDelay: 40 },
    );
    await demoFill(
      page,
      page.locator('#prewarehouse-outbound-logistics-notes'),
      '签收：整托签收完成',
      { charDelay: 40 },
    );
    await pause(page, 1300);
    await demoClick(page, page.getByTestId('prewarehouse-outbound-logistics-action-submit'), { after: 1300 });
    await waitLogistics(api, orderId, 'SIGNED');
    const signed = await getOrder(api, orderId);
    expect(signed.signoff_history.filter((item) => !item.voided_at)).toHaveLength(1);
    await expect(confirmedDetail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已签收', {
      timeout: 20_000,
    });
    await expect(confirmedDetail.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
    await expect(confirmedDetail.getByTestId('prewarehouse-outbound-signoff-void-open')).toHaveCount(0);
    await pause(page, 3800);
    await takeShot(page, '02-outbound-signed-sealed.png');

    batch.orders.main.final_status = 'SIGNED';
    batch.orders.main.source_document_no = signed.source_document_no;
    writeBatch(batch);

    await showCard(page, {
      eyebrow: '02 本章结果',
      title: '已签收：封口，无撤销 / 撤回入口',
      lines: ['装车 / 发运 / 交接 / 签收历史保留操作人与时间'],
      hold: 2900,
    });

    await finish234Chapter({
      context,
      page,
      number: '02',
      title: '出库导入为主入口 + 装车发运交接签收',
      file: '02-outbound-import-to-signed.webm',
      startedAt,
      batch,
      accounts: ['demo_shipyard_admin'],
      notes: 'Real UI: outbound xlsx upload/preview/confirm (1 whole pallet D20FP140146) -> detail; API precondition: whole-pallet confirmation; real UI: load/shipment/handover/signoff and sealed state.',
    });
  } finally {
    await api.dispose().catch(() => {});
  }
});

test('F234-03 签收前整单撤回：库存恢复 + 已签收只读', async ({ browser }) => {
  test.setTimeout(600_000);
  const startedAt = Date.now();
  const batch = readBatch();
  const { context, page } = await open234Page(browser);
  const api = await createApi('admin');
  try {
    const state = await loginState('admin');
    await applySession(context, state);

    await demoGoto(page, '/shipyard-prewarehouse/outbound');
    await expect(page.getByTestId('prewarehouse-outbound-page')).toBeVisible();
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await showCard(page, {
      eyebrow: '03 / 04',
      title: '签收前整单撤回',
      lines: [
        '数据准备（真实 API 前置）：待出库单 QD-TH-20261229-05 整托确认出库',
        '随后在网页办理整单撤回，回查库存恢复与已签收单只读',
      ],
      hold: 3200,
    });

    const withdrawExisting = await findOrderBySource(api, WAREHOUSE_ID, DEMO234.withdrawSourceNo);
    expect(withdrawExisting.status).toBe('PENDING');
    const withdrawOrderId = withdrawExisting.order_id;
    const beforeConfirm = await getOrder(api, withdrawOrderId);
    for (const line of beforeConfirm.lines) {
      await confirmWholePallet(api, withdrawOrderId, line);
    }
    const confirmedOrder = await getOrder(api, withdrawOrderId);
    expect(confirmedOrder.status).toBe('COMPLETED');
    batch.orders.withdraw = {
      order_id: withdrawOrderId,
      source_document_no: DEMO234.withdrawSourceNo,
      status: confirmedOrder.status,
    };
    writeBatch(batch);

    await page.reload();
    await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 30_000 });
    await pause(page, BEAT.load);
    const detail = await openOutboundBySource(page, DEMO234.withdrawSourceNo);
    await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已出库');
    await pause(page, 2600);
    await takeShot(page, '03-outbound-order-confirmed.png');

    await demoClick(page, detail.getByTestId('prewarehouse-outbound-withdraw-open'), { after: 900 });
    const withdrawDialog = page.getByRole('dialog').last();
    await expect(withdrawDialog).toContainText('撤回入库');
    await expect(withdrawDialog).toContainText('整单全部已出数量撤回');
    await pause(page, 2200);
    await takeShot(page, '03-withdraw-dialog.png');

    const targetInputs = withdrawDialog.locator('input[id^="prewarehouse-outbound-withdraw-target-"]');
    const targetCount = await targetInputs.count();
    expect(targetCount).toBe(2);
    for (let index = 0; index < targetCount; index += 1) {
      const input = targetInputs.nth(index);
      const currentTarget = await input.inputValue();
      expect(currentTarget).toMatch(/^(D20-A03|124-A03)$/);
      await demoFill(page, input, currentTarget, { charDelay: 100, after: 500 });
    }
    await demoFill(
      page,
      withdrawDialog.locator('#prewarehouse-outbound-withdraw-reason'),
      '客户提货计划变更，整单撤回入库',
      { charDelay: 45, after: 700 },
    );
    await pause(page, 1800);
    await demoClick(page, page.getByTestId('prewarehouse-outbound-withdraw-submit'), { after: 1300 });
    await expect(detail.getByTestId('prewarehouse-outbound-withdrawn-badge')).toBeVisible({
      timeout: 20_000,
    });
    await expect(detail.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
    const withdrawalHistory = detail.getByTestId('prewarehouse-outbound-withdrawal-history');
    await expect(withdrawalHistory).toContainText('D20-A03');
    await expect(withdrawalHistory).toContainText('124-A03');
    await expect(detail.getByTestId('prewarehouse-outbound-withdrawn-badge')).toContainText('已撤回入库');
    await pause(page, 3600);
    await takeShot(page, '03-outbound-withdrawn-detail.png');

    const withdrawnOrder = await getOrder(api, withdrawOrderId);
    expect(withdrawnOrder.withdrawn).toBe(true);
    expect(withdrawnOrder.withdraw_reason).toBe('客户提货计划变更，整单撤回入库');
    const stock = await listStock(api, WAREHOUSE_ID);
    const restoredChecks = [
      { pallet: 'D20FP140143', spec: '铁舾件', remaining: 6 },
      { pallet: '124FE110122', spec: '管支架', remaining: 6 },
    ];
    const restoredSummary = [];
    for (const check of restoredChecks) {
      const restored = stock.find((item) => item.pallet_no === check.pallet);
      expect(restored, `撤回后 ${check.pallet} 仍在库`).toBeTruthy();
      const spec = specOf(restored, check.spec);
      expect(Number(spec.outbound_quantity)).toBe(0);
      expect(Number(spec.remaining_quantity)).toBe(check.remaining);
      expect(restored.stock_status).toBe('IN_STOCK');
      restoredSummary.push({
        pallet: check.pallet,
        spec: check.spec,
        actual: spec.actual_quantity,
        outbound: spec.outbound_quantity,
        remaining: spec.remaining_quantity,
        status: restored.stock_status,
      });
    }
    batch.orders.withdraw.withdrawn = true;
    batch.orders.withdraw.stock = restoredSummary;
    batch.steps.push({ name: 'withdraw-order-withdrawn-via-ui', at: new Date().toISOString() });
    writeBatch(batch);

    await demoGoto(page, '/shipyard-prewarehouse/locations');
    await expect(page.getByTestId('prewarehouse-locations-page')).toBeVisible();
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await demoClick(page, page.getByTestId('prewarehouse-instock-filter-pallet-no-button'), {
      after: 700,
    });
    await demoClick(
      page,
      page.getByTestId('prewarehouse-instock-filter-pallet-no-option-D20FP140143'),
      { before: 500, after: 1300 },
    );
    await expect(page.locator('.data-table tbody tr')).toHaveCount(1, { timeout: 20_000 });
    await pause(page, 2600);
    await takeShot(page, '03-stock-restored-list.png');

    const stockRow = page.locator('.data-table tbody tr').first();
    await demoClick(page, stockRow.getByRole('button', { name: '查看详情', exact: true }), {
      after: 1400,
    });
    await expect(page.getByTestId('prewarehouse-instock-detail')).toBeVisible({ timeout: 20_000 });
    await pause(page, 2800);
    await takeShot(page, '03-stock-restored-detail.png');
    await closeTopDialog(page);

    await demoGoto(page, '/shipyard-prewarehouse/outbound');
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    const signedDetail = await openOutboundBySource(page, DEMO234.outboundSourceNo);
    await expect(signedDetail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已签收');
    await expect(signedDetail.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
    await expect(signedDetail.getByTestId('prewarehouse-outbound-signoff-void-open')).toHaveCount(0);
    await pause(page, 2800);
    await takeShot(page, '03-signed-order-readonly.png');
    await closeTopDialog(page);

    await showCard(page, {
      eyebrow: '03 本章结果',
      title: '签收前整单撤回：库存恢复 · 历史留痕',
      lines: ['撤回目标库位与原因保留在历史；已签收单仍然封口，无撤回 / 撤销入口'],
      hold: 3000,
    });

    await finish234Chapter({
      context,
      page,
      number: '03',
      title: '签收前整单撤回 + 库存恢复 + 已签收只读',
      file: '03-withdraw-before-sign.webm',
      startedAt,
      batch,
      accounts: ['demo_shipyard_admin'],
      notes: 'API precondition: existing PENDING order QD-TH-20261229-05 whole-pallet confirmed (D20FP140143 + 124FE110122). Real UI: withdraw dialog (targets D20-A03 / 124-A03, reason), withdrawn badge/history, in-stock filter/detail (6+6 restored), signed order QD-TH-20261229-06 read-only.',
    });
  } finally {
    await api.dispose().catch(() => {});
  }
});

test('F234-04 其余页面概览与在库 17 列 CSV 导出', async ({ browser }) => {
  test.setTimeout(600_000);
  const startedAt = Date.now();
  const batch = readBatch();
  const { context, page } = await open234Page(browser);
  try {
    const state = await loginState('admin');
    await applySession(context, state);

    await demoGoto(page, '/shipyard-prewarehouse');
    await expect(page.getByTestId('prewarehouse-page')).toBeVisible();
    await showCard(page, {
      eyebrow: '04 / 04',
      title: '其余页面概览',
      lines: ['到货托盘组 / 在库 / 清点 / 入库异常 / 首页报表 / 厂家档案', '精简表格 + 详情浮窗 + 列筛选，不逐页长铺'],
      hold: 2800,
    });
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await pause(page, 2400);
    await takeShot(page, '04-arrival-pallet-groups.png');

    await demoGoto(page, '/shipyard-prewarehouse/locations');
    await expect(page.getByTestId('prewarehouse-locations-page')).toBeVisible();
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await pause(page, 2400);
    await takeShot(page, '04-instock-list.png');

    const exportButton = page.getByTestId('prewarehouse-instock-export');
    await exportButton.waitFor({ state: 'visible', timeout: 20_000 });
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30_000 }),
      exportButton.click(),
    ]);
    const csvPath = path.join(RUN_DIR, 'instock-export.csv');
    await download.saveAs(csvPath);
    const csv = fs.readFileSync(csvPath, 'utf8');
    const header = csv.replace(/^\uFEFF/, '').split(/\r?\n/)[0];
    expect(header.split(',').length).toBe(17);
    expect(header).toContain('船号');
    expect(download.suggestedFilename()).toMatch(/^prewarehouse-in-stock-\d{8}-\d{6}\.csv$/);
    batch.instockExport = {
      file_name: download.suggestedFilename(),
      header_columns: header.split(',').length,
      bytes: fs.statSync(csvPath).size,
    };
    writeBatch(batch);
    await pause(page, 2600);
    await takeShot(page, '04-instock-csv-export.png');

    await demoGoto(page, '/shipyard-prewarehouse/counting');
    await expect(page.getByTestId('prewarehouse-counting-page')).toBeVisible();
    await pause(page, 2600);
    await takeShot(page, '04-counting.png');

    await demoGoto(page, '/shipyard-prewarehouse/inbound-exceptions');
    await expect(page.getByTestId('inbound-exceptions-page')).toBeVisible();
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await pause(page, 2800);
    await takeShot(page, '04-inbound-exceptions.png');

    await demoGoto(page, '/shipyard-prewarehouse/home');
    await expect(page.locator('.prewarehouse-home-metric').first()).toBeVisible({ timeout: 20_000 });
    await pause(page, 3000);
    await takeShot(page, '04-home-reports.png');

    await demoGoto(page, '/shipyard-prewarehouse/manufacturers');
    await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
    await pause(page, 2600);
    await takeShot(page, '04-manufacturers.png');

    await showCard(page, {
      eyebrow: '演示结束',
      title: '启东前置仓 · 同一数据集全程连贯',
      lines: ['演示录屏与小程序截图共用同一份 DEMO-QD 数据，不还原、不重跑 seed', '谢谢观看'],
      hold: 3200,
    });

    await finish234Chapter({
      context,
      page,
      number: '04',
      title: '其余页面概览 + 在库 CSV 导出',
      file: '04-other-pages-overview.webm',
      startedAt,
      batch,
      accounts: ['demo_shipyard_admin'],
      notes: 'Real read-only pages: arrival/pallet groups, in-stock + 17-column CSV export, counting, inbound exceptions, home reports, manufacturers.',
    });
  } finally {
    // no writes from this chapter; nothing to clean up
  }
});

test.beforeAll(async () => {
  ensureDirs();
  if (!fs.existsSync(BATCH_FILE)) {
    writeBatch(makeDemo234Batch());
  }
});

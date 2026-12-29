import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import {
  PRE,
  WAREHOUSE_ID,
  rawOk,
  rawStatus,
  buildBatchXlsx,
  xlsxMime,
  listStock,
  stockByPallet,
  getStockObject,
  specOf,
  findOrderBySource,
  getOrder,
  createOrder,
  uploadAndConfirmPallet,
  dailySummary,
  reportOverview,
  createApprovedDailyNeed,
  getDailyNeed,
  csvText,
  shanghaiDateTime,
} from './prewarehouse-full-chain.helpers.js';
import {
  BEAT,
  pause,
  demoGoto,
  showCard,
  caption,
  demoClick,
  demoFill,
  demoSelect,
  spotlight,
  slowScrollY,
  slowScrollX,
  closeTopDialog,
  takeScreenshot,
  ensureDemoRunDirs,
  readDemoBatch,
  writeDemoBatch,
  finishChapter,
  loginState,
  applySession,
  openDemoPage,
} from './prewarehouse-demo-record.helpers.js';
import { makeDemoBatch, buildDailyNeedsXlsx } from './prewarehouse-demo-fixtures.js';

test.describe.configure({ mode: 'serial' });

function parseCsvLine(line) {
  const cells = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        value += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        value += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(value);
      value = '';
    } else {
      value += ch;
    }
  }
  cells.push(value);
  return cells;
}

function csvObjects(buffer) {
  const rows = csvText(buffer).split(/\r?\n/).filter((line) => line.length > 0).map(parseCsvLine);
  const [header, ...body] = rows;
  return { header, body };
}

function numeric(value) {
  return Number(value);
}

function delta(current, base) {
  return numeric(current) - numeric(base);
}

async function demoDownload(page, locator) {
  await locator.waitFor({ state: 'visible', timeout: 30_000 });
  await spotlight(page, locator);
  await pause(page, BEAT.before);
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    locator.click(),
  ]);
  const fileName = download.suggestedFilename();
  const filePath = await download.path();
  expect(filePath, `下载 ${fileName} 应得到真实文件`).toBeTruthy();
  const buffer = fs.readFileSync(filePath);
  await pause(page, 1400);
  return { fileName, buffer };
}

async function applySessionAndOpen(context, page, state, route) {
  await applySession(context, state);
  await page.goto(route);
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 30_000 });
  await pause(page, BEAT.load);
}

async function openOutboundDetail(page, orderId) {
  const row = page.locator('.data-table tbody tr').filter({ hasText: orderId }).first();
  await expect(row, `出库单列表应显示订单 ${orderId}`).toBeVisible({ timeout: 20_000 });
  await demoClick(page, row.getByRole('button', { name: '查看详情', exact: true }), { after: 1400 });
  const detail = page.getByTestId('prewarehouse-outbound-detail');
  await expect(detail).toBeVisible();
  await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText(orderId);
  return detail;
}

async function reloadDemoPage(page) {
  await page.reload();
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 30_000 });
  await pause(page, BEAT.load);
}

test.describe('F228 演示用慢节奏全链路录屏（DEMO-QD）', () => {
  test('F228-01 日需表导入 → 表内补录 → 提交 → 经理驳回 → 修改原行 → 重新申请 → 通过', async ({ browser }) => {
    test.setTimeout(900_000);
    ensureDemoRunDirs();
    const startedAt = Date.now();
    const batch = makeDemoBatch();
    writeDemoBatch(batch);
    const { context, page } = await openDemoPage(browser);
    const adminApi = await createApi('admin');
    let managerInfo = null;
    try {
      const users = await rawOk(await adminApi.rawGet('/admin/users?per_page=200'), '读取演示账号');
      managerInfo = (users.users || []).find((user) => user.username === 'demo_shipyard_manager');
      expect(managerInfo, '演示经理账号应存在').toBeTruthy();
      await rawOk(
        await adminApi.rawJson('PUT', `/admin/users/${managerInfo.user_id}`, { warehouse_id: WAREHOUSE_ID }),
        '临时把演示经理绑定到 DEMO-QD',
      );
      const adminState = await loginState('admin');
      const managerState = await loginState('manager');

      await applySession(context, adminState);
      await demoGoto(page, '/shipyard-prewarehouse/daily-needs');
      await expect(page.getByTestId('daily-needs-page')).toBeVisible();
      await showCard(page, {
        eyebrow: '01 / 05',
        title: '日需表每日导入与表内申请',
        lines: [
          '导入客户日需表（合成 fixture）→ 表内补录 → 提交申请',
          '经理驳回 → 修改原行 → 重新申请 → 审批通过，旧记录保留在历史中',
        ],
        hold: 3400,
      });
      await pause(page, 600);

      await demoFill(page, page.getByTestId('daily-needs-filter-ship-no'), batch.ship_no, { charDelay: 35 });
      await demoClick(page, page.getByTestId('daily-needs-filter-submit'));
      await expect(page.getByTestId('daily-needs-empty')).toBeVisible({ timeout: 20_000 });

      await caption(
        page,
        '准备导入合成日需表',
        [
          batch.daily_file_name,
          '工作簿结构：多 sheet（管电 / 铁舾）· 现场状态列无表头 · 含空值 · 3 组资源列',
        ],
        3000,
      );
      const fileBuffer = buildDailyNeedsXlsx(batch);
      const importButton = page.getByTestId('daily-needs-import');
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        (async () => {
          await spotlight(page, importButton);
          await pause(page, BEAT.before);
          await importButton.click();
        })(),
      ]);
      await chooser.setFiles({
        name: batch.daily_file_name,
        mimeType: xlsxMime(),
        buffer: fileBuffer,
      });
      const importResult = page.getByTestId('daily-needs-import-result');
      await expect(importResult).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId('daily-needs-import-count-created')).toContainText('4');
      await expect(page.getByTestId('daily-needs-import-count-unchanged')).toContainText('0');
      await expect(page.getByTestId('daily-needs-import-sheets')).toContainText('管电');
      await expect(page.getByTestId('daily-needs-import-sheets')).toContainText('铁舾');
      await expect(page.getByTestId('daily-needs-import-warning-0')).toBeVisible();
      await expect(page.getByTestId('daily-needs-import-warnings')).toContainText('1');
      await pause(page, BEAT.result + 1000);
      await takeScreenshot(page, '01-import-result.png');

      const list = await rawOk(
        await adminApi.rawGet(
          `${PRE}/daily-needs?warehouse_id=${WAREHOUSE_ID}&ship_no=${encodeURIComponent(batch.ship_no)}&limit=100&offset=0`,
        ),
        '读取演示日需',
      );
      expect(list.total, '本批导入应得到 4 条唯一日需').toBe(4);
      for (const key of ['d1', 'd2', 'd3', 'd4']) {
        const row = batch.daily_rows[key];
        const item = list.items.find((entry) => entry.pallet_no === row.pallet_no);
        expect(item, `${key} 应导入并可按行键匹配`).toBeTruthy();
        batch.daily_need_ids[key] = item.id;
      }
      writeDemoBatch(batch);

      await expect(page.getByTestId('daily-needs-table')).toBeVisible({ timeout: 20_000 });
      const needId = batch.daily_need_ids.d1;
      await expect(page.getByTestId(`daily-need-row-${needId}`)).toBeVisible();
      const tableWrap = page.locator('.daily-needs-table-wrap').first();
      await caption(
        page,
        '真实列格式：21 个客户列 + 系统列',
        ['固定展示 3 组配送资源/配送员；第 4 组起自动追加；宽表可横向滚动'],
        2600,
      );
      await slowScrollX(page, tableWrap, { steps: 10, delay: 380 });
      await pause(page, 1500);
      await slowScrollX(page, tableWrap, { steps: 6, delay: 240, direction: -1 });
      await pause(page, 800);

      const resourceSelect = page.getByTestId(`daily-need-resource-${needId}-1`);
      const workerSelect = page.getByTestId(`daily-need-worker-${needId}-1`);
      await expect(resourceSelect).toBeEnabled({ timeout: 20_000 });
      await expect(resourceSelect).toContainText('演示叉车A', { timeout: 20_000 });
      await expect(workerSelect).toContainText('演示配送员甲', { timeout: 20_000 });
      await demoFill(page, page.getByTestId(`daily-need-input-${needId}-applicant_name`), '演示申请人甲', {
        charDelay: 75,
      });
      await demoFill(page, page.getByTestId(`daily-need-input-${needId}-delivery_address`), '启东前置仓 1 号门（补录）', {
        charDelay: 55,
      });
      await demoSelect(page, resourceSelect, { label: '演示叉车A' });
      await demoSelect(page, workerSelect, { label: '演示配送员甲' });
      await pause(page, 2200);

      await demoClick(page, page.getByTestId(`daily-need-save-${needId}`), { after: 1500 });
      await expect(page.getByTestId('daily-needs-success')).toContainText('日需内容与资源安排已保存', {
        timeout: 20_000,
      });
      await expect(page.getByTestId(`daily-need-input-${needId}-applicant_name`)).toHaveValue('演示申请人甲', {
        timeout: 20_000,
      });
      await pause(page, 3600);
      await takeScreenshot(page, '01-inline-saved.png');

      await demoClick(page, page.getByTestId(`daily-need-submit-${needId}`), { after: 1600 });
      await expect(page.getByTestId(`daily-need-cell-${needId}-status`)).toContainText('待审批', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('daily-needs-success')).toContainText('申请已提交', { timeout: 20_000 });
      await pause(page, BEAT.result);
      await takeScreenshot(page, '01-submitted.png');

      await showCard(page, {
        eyebrow: '切换账号',
        title: '仓库经理审批',
        lines: [
          '账号：demo_shipyard_manager（SHIPYARD_MANAGER）',
          '数据准备：演示期间临时把经理绑定到 DEMO-QD；录后整库还原',
        ],
        hold: BEAT.switch,
      });
      await applySessionAndOpen(context, page, managerState, '/shipyard-prewarehouse/daily-needs');
      await expect(page.getByTestId('daily-needs-page')).toBeVisible();
      await demoFill(page, page.getByTestId('daily-needs-filter-ship-no'), batch.ship_no, { charDelay: 35 });
      await demoClick(page, page.getByTestId('daily-needs-filter-submit'));
      await expect(page.getByTestId(`daily-need-row-${needId}`)).toBeVisible({ timeout: 20_000 });
      await demoClick(page, page.getByTestId(`daily-need-view-${needId}`), { after: 1500 });
      const detail = page.getByTestId('daily-need-detail');
      await expect(detail).toBeVisible();
      await expect(page.getByTestId('detail-status')).toContainText('待审批', { timeout: 20_000 });
      await pause(page, 2200);

      const rejectReason = '请补充配送资源并核对现场状态后再提交';
      await demoClick(page, detail.getByTestId('open-reject'));
      await demoFill(page, page.locator('#daily-need-reject-reason'), rejectReason, { charDelay: 65 });
      await pause(page, 1800);
      await demoClick(page, page.getByTestId('confirm-reject'), { after: 1300 });
      await expect(page.getByTestId('detail-status')).toContainText('已驳回', { timeout: 20_000 });
      await expect(page.getByTestId('detail-rejection-reason')).toContainText(rejectReason, { timeout: 20_000 });
      await pause(page, BEAT.result + 1200);
      await takeScreenshot(page, '01-rejected-detail.png');
      await closeTopDialog(page);
      await expect(page.getByTestId(`daily-need-row-${needId}`)).toContainText('已驳回');
      await pause(page, 2600);

      await showCard(page, {
        eyebrow: '切换账号',
        title: '管理员修改原行并重新申请',
        lines: ['仍是同一个 need，不新增行；第一次驳回记录保留在历史中'],
        hold: BEAT.switch,
      });
      await applySessionAndOpen(context, page, adminState, '/shipyard-prewarehouse/daily-needs');
      await demoFill(page, page.getByTestId('daily-needs-filter-ship-no'), batch.ship_no, { charDelay: 35 });
      await demoClick(page, page.getByTestId('daily-needs-filter-submit'));
      await expect(page.getByTestId(`daily-need-row-${needId}`)).toContainText('已驳回', { timeout: 20_000 });
      await demoFill(page, page.getByTestId(`daily-need-input-${needId}-contact_name`), '演示联系人乙（更新）', {
        charDelay: 70,
      });
      await demoSelect(page, page.getByTestId(`daily-need-resource-${needId}-1`), { label: '演示牵引车B' });
      await pause(page, 2000);
      await demoClick(page, page.getByTestId(`daily-need-submit-${needId}`), { after: 1500 });
      await expect(page.getByTestId(`daily-need-cell-${needId}-status`)).toContainText('待审批', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('daily-needs-success')).toContainText('已重新提交同一日需申请', {
        timeout: 20_000,
      });
      const resubmitted = await getDailyNeed(adminApi, needId);
      expect(resubmitted.application_status).toBe('PENDING');
      expect(resubmitted.attempt_no).toBe(2);
      expect(resubmitted.applications).toHaveLength(2);
      expect(resubmitted.applications[0].rejection_reason).toBe(rejectReason);
      await pause(page, BEAT.result);
      await takeScreenshot(page, '01-resubmitted.png');

      await showCard(page, {
        eyebrow: '切换账号',
        title: '经理复核并通过',
        lines: ['同一行第二次申请：attempt_no = 2', '批准后回到只读；旧驳回原因仍可在历史中查看'],
        hold: BEAT.switch,
      });
      await applySessionAndOpen(context, page, managerState, '/shipyard-prewarehouse/daily-needs');
      await demoFill(page, page.getByTestId('daily-needs-filter-ship-no'), batch.ship_no, { charDelay: 35 });
      await demoClick(page, page.getByTestId('daily-needs-filter-submit'));
      await expect(page.getByTestId(`daily-need-row-${needId}`)).toBeVisible({ timeout: 20_000 });
      await demoClick(page, page.getByTestId(`daily-need-view-${needId}`), { after: 1500 });
      await expect(page.getByTestId('daily-need-detail')).toBeVisible();
      await expect(page.getByTestId('detail-status')).toContainText('待审批', { timeout: 20_000 });
      await pause(page, 1800);
      await demoClick(page, page.getByTestId('approve-application'), { after: 1500 });
      await expect(page.getByTestId('detail-status')).toContainText('已同意', { timeout: 20_000 });
      await pause(page, 1400);
      const historyList = page.getByTestId('history-list');
      await expect(historyList).toContainText(rejectReason, { timeout: 20_000 });
      await historyList.scrollIntoViewIfNeeded();
      await pause(page, BEAT.result + 1600);
      await takeScreenshot(page, '01-approved-history.png');
      const finalNeed = await getDailyNeed(adminApi, needId);
      expect(finalNeed.application_status).toBe('APPROVED');
      expect(finalNeed.attempt_no).toBe(2);
      expect(finalNeed.applications).toHaveLength(2);
      expect(finalNeed.applications[0].status).toBe('REJECTED');
      expect(finalNeed.applications[0].rejection_reason).toBe(rejectReason);
      expect(finalNeed.applications[1].status).toBe('APPROVED');
      batch.daily_needs.d1 = {
        id: needId,
        reject_reason: rejectReason,
        attempt_no: 2,
        status: 'APPROVED',
      };
      writeDemoBatch(batch);

      await closeTopDialog(page);
      await showCard(page, {
        eyebrow: '01 本章结果',
        title: '导入 → 补录 → 提交 → 驳回 → 修改重申 → 通过',
        lines: [
          '同一 need 两次尝试；旧驳回原因和申请历史保留',
          '真实 21 个客户列 + 系统列完整呈现',
        ],
        hold: 3200,
      });
      await finishChapter({
        context,
        page,
        number: '01',
        title: '日需表导入与表内申请',
        file: '01-daily-needs-import-inline.webm',
        startedAt,
        batch,
        accounts: ['demo_shipyard_admin', 'demo_shipyard_manager'],
        preconditions: [
          '临时把经理账号绑定到 DEMO-QD（真实 Admin API；录后整库还原）',
          '日需表为合成 fixture（多 sheet、无表头现场状态列、含空值、无客户 PII）',
        ],
      });
    } finally {
      if (managerInfo) {
        try {
          await adminApi.rawJson('PUT', `/admin/users/${managerInfo.user_id}`, {
            warehouse_id: managerInfo.warehouse_id,
          });
        } catch {
          // The recording runner always restores the database as well.
        }
      }
      await adminApi.dispose().catch(() => {});
    }
  });

  test('F228-02 入库导入 → 实收/在库 → 移库 → 17 列导出', async ({ browser }) => {
    test.setTimeout(720_000);
    const startedAt = Date.now();
    const batch = readDemoBatch();
    const { context, page } = await openDemoPage(browser);
    const api = await createApi('admin');
    try {
      const adminState = await loginState('admin');
      await applySession(context, adminState);
      await demoGoto(page, '/shipyard-prewarehouse');
      await showCard(page, {
        eyebrow: '02 / 05',
        title: '入库导入 → 实收 / 在库 → 移库',
        lines: [
          '导入客户交货清单（合成 fixture）→ 到货导入记录',
          '清点实收后在库，查看当前库位 / 原始库位，并办理一次移库',
        ],
        hold: 3400,
      });
      await pause(page, 500);

      await demoClick(page, page.getByRole('button', { name: '导入交货明细', exact: true }));
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await dialog.locator('#prewarehouse-import-file').setInputFiles({
        name: batch.file_name,
        mimeType: xlsxMime(),
        buffer: buildBatchXlsx(batch),
      });
      await expect(dialog.getByTestId('prewarehouse-import-file-name')).toHaveText(batch.file_name);
      await pause(page, 2400);
      await demoClick(page, dialog.getByRole('button', { name: '导入', exact: true }), { after: 1600 });
      await expect(dialog).toHaveCount(0);
      const notice = page.getByTestId('prewarehouse-import-notice');
      await expect(notice).toBeVisible();
      await expect(notice).toContainText('4 个托盘组、4 条物资');
      await pause(page, BEAT.result + 800);
      await takeScreenshot(page, '02-inbound-import.png');

      await reloadDemoPage(page);
      const importsSection = page.getByTestId('prewarehouse-inbound-imports-section');
      await expect(importsSection).toBeVisible({ timeout: 20_000 });
      await importsSection.scrollIntoViewIfNeeded();
      await expect(importsSection).toContainText(batch.file_name, { timeout: 20_000 });
      await pause(page, 3400);
      const imports = await rawOk(
        await api.rawGet(
          `${PRE}/imports?warehouse_id=${WAREHOUSE_ID}&limit=50&offset=0&q=${encodeURIComponent(batch.tag)}`,
        ),
        '入库导入记录',
      );
      expect(imports.total).toBe(1);
      const importRecord = imports.items[0];
      expect(importRecord.source_file_name).toBe(batch.file_name);
      expect(importRecord.accepted_row_count).toBe(4);
      expect(importRecord.pallet_group_count).toBe(4);
      expect(importRecord.item_count).toBe(4);

      await showCard(page, {
        eyebrow: '数据准备（真实 API 前置）',
        title: '清点实收登记',
        lines: [
          '管理端当前没有逐托盘清点登记入口，使用现场同款真实 API 完成 4 个 PALLET 实收',
          '随后回到页面查看真实在库结果；未修改产品代码',
        ],
        hold: 3400,
      });
      const opened = await rawStatus(
        await api.rawPost(`${PRE}/drawing-counting/sessions`, {
          warehouse_id: WAREHOUSE_ID,
          delivery_note_no: batch.delivery_note_no,
        }),
        201,
        '打开清点会话',
      );
      const sessionId = opened.session.session_id;
      for (const key of batch.order) {
        const row = batch.rows[key];
        await rawStatus(
          await api.rawPost(`${PRE}/drawing-counting/sessions/${sessionId}/registrations`, {
            entry_mode: 'PALLET',
            ship_no: row.ship_no,
            pallet_no: row.pallet_no,
            reported_quantity: row.quantity,
            allocations: [{
              target_kind: 'PALLET',
              pallet_no: row.pallet_no,
              material_spec: row.material_spec,
              actual_quantity: row.quantity,
              actual_storage_location: row.storage_location,
            }],
          }),
          201,
          `清点登记 ${key}`,
        );
      }
      const closed = await rawOk(
        await api.rawPost(`${PRE}/drawing-counting/sessions/${sessionId}/close`, {}),
        '关闭清点会话',
      );
      expect(closed.session.status).toBe('CLOSED');

      const objects = await listStock(api, WAREHOUSE_ID, importRecord.import_id);
      expect(objects).toHaveLength(4);
      batch.import_id = importRecord.import_id;
      batch.drawing_session_id = sessionId;
      batch.objects = {};
      for (const key of batch.order) {
        const row = batch.rows[key];
        const object = stockByPallet(objects, row.pallet_no);
        batch.objects[key] = object.object_id;
        expect(object.object_type).toBe('PALLET');
        expect(object.ship_no).toBe(row.ship_no);
        expect(object.actual_storage_locations).toEqual([row.storage_location]);
        const spec = specOf(object, row.material_spec);
        expect(numeric(spec.actual_quantity)).toBe(numeric(row.quantity));
        expect(numeric(spec.remaining_quantity)).toBe(numeric(row.quantity));
        expect(spec.stock_status).toBe('IN_STOCK');
      }
      batch.base_report = await reportOverview(api, WAREHOUSE_ID);
      batch.base_daily_summary = await dailySummary(api, WAREHOUSE_ID);
      batch.steps.push({ name: 'receipts-created', at: new Date().toISOString() });
      writeDemoBatch(batch);

      await demoGoto(page, '/shipyard-prewarehouse/locations');
      await expect(page.getByTestId('prewarehouse-locations-page')).toBeVisible();
      await pause(page, 1200);
      await demoFill(page, page.locator('#prewarehouse-instock-keyword'), batch.tag, { charDelay: 45 });
      await page.keyboard.press('Enter');
      await pause(page, BEAT.after + 600);
      const rowA = page.locator('.data-table tbody tr').filter({ hasText: batch.rows.a.pallet_no });
      const rowB = page.locator('.data-table tbody tr').filter({ hasText: batch.rows.b.pallet_no });
      await expect(rowA).toBeVisible({ timeout: 20_000 });
      await expect(rowB).toBeVisible();
      await pause(page, 3000);
      await demoClick(
        page,
        page.locator('[data-testid="prewarehouse-location-card"]').filter({ hasText: batch.rows.a.storage_location }),
        { after: 1500 },
      );
      await expect(rowB).toHaveCount(0, { timeout: 20_000 });
      await expect(rowA).toBeVisible();
      await pause(page, 3400);

      await demoClick(page, rowA.getByRole('button', { name: '查看详情', exact: true }), { after: 1400 });
      const detailDialog = page.getByRole('dialog');
      await expect(detailDialog).toBeVisible();
      await expect(detailDialog.getByTestId('prewarehouse-instock-receipt')).toContainText(
        batch.rows.a.storage_location,
      );
      await expect(detailDialog.getByTestId('prewarehouse-instock-receipt')).toContainText(batch.delivery_note_no);
      await pause(page, BEAT.result);
      await takeScreenshot(page, '02-instock-detail.png');
      await closeTopDialog(page);
      await demoClick(page, page.getByRole('button', { name: '清除全部筛选', exact: true }));

      const rowK = batch.rows.k;
      const newLocationK = `LOC-K-NEW-${batch.tag}`;
      await demoFill(page, page.locator('#prewarehouse-instock-keyword'), rowK.pallet_no, { charDelay: 40 });
      await page.keyboard.press('Enter');
      await pause(page, BEAT.after + 500);
      const rowKLocator = page.locator('.data-table tbody tr').filter({ hasText: rowK.pallet_no });
      await expect(rowKLocator).toBeVisible({ timeout: 20_000 });
      await pause(page, 1800);
      await demoClick(page, rowKLocator.getByTestId('prewarehouse-row-move'));
      await expect(page.getByTestId('prewarehouse-move-form')).toBeVisible();
      await demoFill(page, page.locator('#prewarehouse-move-target'), newLocationK, { charDelay: 45 });
      await demoFill(page, page.locator('#prewarehouse-move-note'), `F228 演示移库-${batch.tag}`, {
        charDelay: 40,
      });
      await pause(page, 1600);
      await demoClick(page, page.getByTestId('prewarehouse-move-submit'), { after: 1400 });
      await expect(page.getByTestId('prewarehouse-move-success')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      const movedObject = await getStockObject(api, WAREHOUSE_ID, batch.import_id, rowK.pallet_no);
      const movedSpec = specOf(movedObject, rowK.material_spec);
      expect(movedObject.actual_storage_locations).toEqual([newLocationK]);
      expect(movedSpec.receipts[0].actual_storage_location).toBe(rowK.storage_location);
      await expect(page.locator('.data-table tbody tr').filter({ hasText: rowK.pallet_no })).toContainText(
        newLocationK,
      );
      await pause(page, BEAT.result);
      await takeScreenshot(page, '02-moved.png');

      const stockCsvDownload = await demoDownload(page, page.getByTestId('prewarehouse-instock-export'));
      const stockCsv = csvObjects(stockCsvDownload.buffer);
      expect(stockCsv.header).toEqual([
        '仓库ID', '对象ID', '对象类型', '船号', '托盘号', '图号', '物资名称', '物资规格',
        '实收数量', '已出数量', '撤回数量', '剩余数量', '库存状态', '当前库位',
        '原始实收库位', '送货单号', '导入ID',
      ]);
      const movedRow = stockCsv.body.find((cells) => cells[4] === rowK.pallet_no);
      expect(movedRow, '在库 CSV 应含本批移库对象').toBeTruthy();
      expect(movedRow[13]).toBe(newLocationK);
      expect(movedRow[14]).toBe(rowK.storage_location);
      expect(movedRow[12]).toBe('IN_STOCK');
      batch.locations.k = { original: rowK.storage_location, current: newLocationK };
      writeDemoBatch(batch);
      await caption(
        page,
        '在库清单 CSV（17 列）',
        [
          `文件：${stockCsvDownload.fileName}`,
          `当前库位：${newLocationK}`,
          `原始实收库位：${rowK.storage_location}（移库不改变原始记录）`,
        ],
        3800,
      );
      await takeScreenshot(page, '02-instock-export-caption.png');
      await showCard(page, {
        eyebrow: '02 本章结果',
        title: '入库导入 → 实收 / 在库 → 移库',
        lines: ['4 个托盘实收；移库后当前库位与原始实收库位同表可查'],
        hold: 2800,
      });
      await finishChapter({
        context,
        page,
        number: '02',
        title: '入库导入与在库移库',
        file: '02-inbound-instock-move.webm',
        startedAt,
        batch,
        accounts: ['demo_shipyard_admin'],
        preconditions: ['清点实收登记通过真实 drawing-counting API 完成（管理端暂无入口）'],
      });
    } finally {
      await api.dispose().catch(() => {});
    }
  });

  test('F228-03 出库 → 装车 → 发运 → 交接 → 签收封口', async ({ browser }) => {
    test.setTimeout(720_000);
    const startedAt = Date.now();
    const batch = readDemoBatch();
    const row = batch.rows.a;
    const { context, page } = await openDemoPage(browser);
    const api = await createApi('admin');
    try {
      const adminState = await loginState('admin');
      await applySession(context, adminState);
      await demoGoto(page, '/shipyard-prewarehouse/outbound');
      await expect(page.getByTestId('prewarehouse-outbound-page')).toBeVisible();
      await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
      await showCard(page, {
        eyebrow: '03 / 05',
        title: '出库 → 装车 → 发运 → 交接 → 签收',
        lines: [
          '网页真实新建手工出库单，选择同一批 A 托盘',
          '现场整托确认后，网页依次办理装车、发运、交接、签收',
        ],
        hold: 3400,
      });
      await pause(page, 500);

      await demoClick(page, page.getByTestId('prewarehouse-outbound-create-button'));
      const createDialog = page.getByRole('dialog');
      await expect(createDialog).toContainText('新建手工出库单');
      const sourceNo = `F228-A-UI-${batch.tag}`;
      await demoFill(page, createDialog.locator('#prewarehouse-outbound-source-document'), sourceNo, { charDelay: 35 });
      await demoFill(page, createDialog.locator('#prewarehouse-outbound-ship-0'), row.ship_no, { charDelay: 35 });
      await demoFill(page, createDialog.locator('#prewarehouse-outbound-pallet-0'), row.pallet_no, { charDelay: 35 });
      await demoFill(page, createDialog.locator('#prewarehouse-outbound-spec-0'), row.material_spec, { charDelay: 40 });
      await demoFill(page, createDialog.locator('#prewarehouse-outbound-quantity-0'), row.quantity, { charDelay: 120 });
      await pause(page, 2000);
      await demoClick(page, createDialog.getByRole('button', { name: '创建出库单', exact: true }), { after: 1300 });
      await expect(page.getByTestId('prewarehouse-outbound-detail-summary')).toContainText(sourceNo, {
        timeout: 20_000,
      });
      const found = await findOrderBySource(api, WAREHOUSE_ID, sourceNo);
      const order = {
        order_id: found.order_id,
        line_id: found.lines[0].line_id,
        source_document_no: sourceNo,
      };
      expect(found.status).toBe('PENDING');
      expect(found.origin_type).toBe('PICKUP');
      const detail = page.getByTestId('prewarehouse-outbound-detail');
      await expect(detail).toBeVisible();
      await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('待出库');
      await pause(page, 3200);
      await takeScreenshot(page, '03-order-created.png');

      await showCard(page, {
        eyebrow: '数据准备（真实 API 前置）',
        title: '现场整托确认出库',
        lines: [
          '管理端无确认出库入口（由现场小程序承担），此处用真实 API 上传吊牌并整托确认',
          '随后回到网页详情办理装车 / 发运 / 交接 / 签收',
        ],
        hold: 3400,
      });
      const { confirmed } = await uploadAndConfirmPallet(api, order, 'a');
      expect(confirmed.fulfillment_status ?? confirmed.status).toBe('COMPLETED');
      order.confirmation_id = confirmed.confirmations[0].record_id;
      order.confirmed_at = confirmed.confirmations[0].created_at;
      batch.orders.a = order;
      writeDemoBatch(batch);

      await reloadDemoPage(page);
      const detailAfterConfirm = await openOutboundDetail(page, order.order_id);
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已出库');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-confirmations')).toContainText(
        'demo_shipyard_admin',
      );
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-confirmations')).toContainText(
        shanghaiDateTime(order.confirmed_at),
      );
      await pause(page, BEAT.result);
      await takeScreenshot(page, '03-confirmed.png');

      await demoClick(page, detailAfterConfirm.getByTestId('prewarehouse-outbound-load-open'));
      await demoFill(
        page,
        page.locator('#prewarehouse-outbound-loading-action-input'),
        `F228-装车-${batch.tag}`,
        { charDelay: 45 },
      );
      await pause(page, 1800);
      await demoClick(page, page.getByTestId('prewarehouse-outbound-loading-action-submit'), { after: 1300 });
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 })
        .toBe('LOADED');
      const afterLoad = await getOrder(api, order.order_id);
      expect(afterLoad.loading.loaded_by).toBe('demo_shipyard_admin');
      expect(afterLoad.loading.notes).toBe(`F228-装车-${batch.tag}`);
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-current-loading')).toContainText(
        'demo_shipyard_admin',
        { timeout: 20_000 },
      );
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-current-loading')).toContainText(
        shanghaiDateTime(afterLoad.loading.loaded_at),
      );
      await pause(page, BEAT.result);
      await takeScreenshot(page, '03-loaded.png');

      await demoClick(page, detailAfterConfirm.getByTestId('prewarehouse-outbound-shipment-create-open'));
      await demoFill(
        page,
        page.locator('#prewarehouse-outbound-logistics-notes'),
        `F228-发运-${batch.tag}`,
        { charDelay: 45 },
      );
      await pause(page, 1600);
      await demoClick(page, page.getByTestId('prewarehouse-outbound-logistics-action-submit'), { after: 1300 });
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 })
        .toBe('SHIPPED');
      const afterShipment = await getOrder(api, order.order_id);
      expect(afterShipment.shipment.confirmed_by).toBe('demo_shipyard_admin');
      await expect(page.getByRole('dialog').last()).toContainText('已发运');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-shipment-history-item').first()).toContainText(
        'demo_shipyard_admin',
        { timeout: 20_000 },
      );
      await pause(page, BEAT.result);
      await takeScreenshot(page, '03-shipped.png');

      const handoverParty = `F228交接方-${batch.tag}`;
      await demoClick(page, detailAfterConfirm.getByTestId('prewarehouse-outbound-handover-create-open'));
      await demoFill(page, page.locator('#prewarehouse-outbound-logistics-counterparty'), handoverParty, {
        charDelay: 40,
      });
      await demoFill(page, page.locator('#prewarehouse-outbound-logistics-notes'), `F228-交接-${batch.tag}`, {
        charDelay: 45,
      });
      await pause(page, 1600);
      await demoClick(page, page.getByTestId('prewarehouse-outbound-logistics-action-submit'), { after: 1300 });
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 })
        .toBe('HANDED_OVER');
      const afterHandover = await getOrder(api, order.order_id);
      expect(afterHandover.handover.confirmed_by).toBe('demo_shipyard_admin');
      expect(afterHandover.handover.counterparty).toBe(handoverParty);
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-handover-history-item').first()).toContainText(
        handoverParty,
        { timeout: 20_000 },
      );
      await pause(page, BEAT.result);
      await takeScreenshot(page, '03-handed-over.png');

      const signParty = `F228签收方-${batch.tag}`;
      await demoClick(page, detailAfterConfirm.getByTestId('prewarehouse-outbound-signoff-create-open'));
      await demoFill(page, page.locator('#prewarehouse-outbound-logistics-counterparty'), signParty, {
        charDelay: 40,
      });
      await demoFill(page, page.locator('#prewarehouse-outbound-logistics-notes'), `F228-签收-${batch.tag}`, {
        charDelay: 45,
      });
      await pause(page, 1800);
      await demoClick(page, page.getByTestId('prewarehouse-outbound-logistics-action-submit'), { after: 1300 });
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 })
        .toBe('SIGNED');
      const signed = await getOrder(api, order.order_id);
      expect(signed.signoff.confirmed_by).toBe('demo_shipyard_admin');
      expect(signed.signoff.counterparty).toBe(signParty);
      expect(signed.signoff_history.filter((item) => !item.voided_at)).toHaveLength(1);
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已签收', {
        timeout: 20_000,
      });
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
      for (const id of [
        'prewarehouse-outbound-load-open',
        'prewarehouse-outbound-unload-open',
        'prewarehouse-outbound-shipment-create-open',
        'prewarehouse-outbound-shipment-void-open',
        'prewarehouse-outbound-handover-create-open',
        'prewarehouse-outbound-handover-void-open',
        'prewarehouse-outbound-signoff-create-open',
        'prewarehouse-outbound-signoff-void-open',
      ]) {
        await expect(detailAfterConfirm.getByTestId(id)).toHaveCount(0);
      }
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-signoff-history-item').first()).toContainText(
        signParty,
      );
      await pause(page, 5600);
      await takeScreenshot(page, '03-signed-sealed.png');

      const voidSignoff = await api.rawJson('POST', `${PRE}/outbound-orders/${order.order_id}/signoff/void`, {
        reason: 'F228 签收封口验证',
      });
      expect(voidSignoff.status).toBe(409);
      expect(voidSignoff.body.reason).toBe('SIGNED_IS_FINAL');
      const withdrawSigned = await api.rawPost(`${PRE}/outbound-orders/${order.order_id}/withdraw`, {
        client_request_id: `F228-signed-withdraw-${Date.now()}`,
        reason: 'F228 签收后撤回应被拒绝',
        targets: [],
      });
      expect(withdrawSigned.status).toBe(409);
      expect(withdrawSigned.body.reason).toBe('SIGNED_IS_FINAL');

      const stock = await getStockObject(api, WAREHOUSE_ID, batch.import_id, row.pallet_no);
      const spec = specOf(stock, row.material_spec);
      expect(numeric(spec.actual_quantity)).toBe(5);
      expect(numeric(spec.outbound_quantity)).toBe(5);
      expect(numeric(spec.withdrawn_quantity)).toBe(0);
      expect(numeric(spec.remaining_quantity)).toBe(0);
      expect(spec.stock_status).toBe('OUTBOUND');
      batch.orders.a = {
        ...order,
        final: signed,
        inventory: {
          actual: spec.actual_quantity,
          outbound: spec.outbound_quantity,
          withdrawn: spec.withdrawn_quantity,
          remaining: spec.remaining_quantity,
          stock_status: spec.stock_status,
        },
      };
      batch.steps.push({ name: 'main-a-signed', at: new Date().toISOString() });
      writeDemoBatch(batch);

      await showCard(page, {
        eyebrow: '03 本章结果',
        title: '已签收：封口，无撤销 / 撤回入口',
        lines: ['装车 / 发运 / 交接 / 签收历史保留操作人与时间'],
        hold: 3000,
      });
      await finishChapter({
        context,
        page,
        number: '03',
        title: '出库装车发运交接签收',
        file: '03-outbound-signed.webm',
        startedAt,
        batch,
        accounts: ['demo_shipyard_admin'],
        preconditions: ['整托确认出库通过真实 API（吊牌照片 + PALLET 确认）完成；其余装车/发运/交接/签收均为网页真实操作'],
      });
    } finally {
      await api.dispose().catch(() => {});
    }
  });

  test('F228-04 同一批 B 托盘：已出库 → 签收前整单撤回 → 库存恢复 / 日需释放 → 已签收单只读', async ({ browser }) => {
    test.setTimeout(720_000);
    const startedAt = Date.now();
    const batch = readDemoBatch();
    const row = batch.rows.b;
    const { context, page } = await openDemoPage(browser);
    const api = await createApi('admin');
    const managerApi = await createApi('manager');
    try {
      const adminState = await loginState('admin');
      await applySession(context, adminState);
      await demoGoto(page, '/shipyard-prewarehouse/outbound');
      await showCard(page, {
        eyebrow: '04 / 05',
        title: '签收前整单撤回',
        lines: [
          '同一批 B 托盘：已批准日需关联出库单 → 整单确认出库',
          'F213 浮窗：整单摘要 → 来源库位预填 / 改目标 → 原因 → 提交',
          '展示已撤回标识、历史、库存恢复与日需释放；已签收单保持封口',
        ],
        hold: 3800,
      });
      await showCard(page, {
        eyebrow: '数据准备（真实 API 前置）',
        title: '已批准日需 + 关联出库 + 整托确认',
        lines: [
          '用真实 API 创建并审批 B 托盘的配送日需（含合成配送资源/配送员基础资料）',
          '再关联同一批 B 托盘的出库单并完成现场整托确认，随后进入网页整单撤回',
        ],
        hold: 3600,
      });
      const base = batch.base_daily_summary;
      const approvedSummary = await dailySummary(managerApi, WAREHOUSE_ID);
      const need = await createApprovedDailyNeed(managerApi, batch, 'b');
      const afterApprove = await dailySummary(managerApi, WAREHOUSE_ID);
      expect(delta(afterApprove.total, approvedSummary.total)).toBe(1);
      expect(delta(afterApprove.application_status.APPROVED, approvedSummary.application_status.APPROVED)).toBe(1);
      batch.daily_needs.b = need;
      const order = await createOrder(api, batch, 'b', { sourceSuffix: batch.tag, dailyNeedIds: [need.id] });
      expect(order.created.origin_type).toBe('DAILY_DELIVERY');
      expect(order.created.status).toBe('PENDING');
      expect(order.created.daily_need_count).toBe(1);
      expect(order.created.daily_needs[0].id).toBe(need.id);
      const { confirmed } = await uploadAndConfirmPallet(api, order, 'b');
      order.confirmation_id = confirmed.confirmations[0].record_id;
      order.confirmed_at = confirmed.confirmations[0].created_at;
      batch.orders.b = order;
      writeDemoBatch(batch);
      const afterConfirm = await dailySummary(managerApi, WAREHOUSE_ID);
      expect(delta(afterConfirm.approved_outbound_progress.COMPLETED_NOT_LOADED, base.approved_outbound_progress.COMPLETED_NOT_LOADED))
        .toBe(1);
      const linkedNeed = await getDailyNeed(managerApi, need.id);
      expect(linkedNeed.outbound_order_id).toBe(order.order_id);

      const beforeWithdrawObject = await getStockObject(api, WAREHOUSE_ID, batch.import_id, row.pallet_no);
      const beforeSpec = specOf(beforeWithdrawObject, row.material_spec);
      expect(numeric(beforeSpec.outbound_quantity)).toBe(3);
      expect(numeric(beforeSpec.remaining_quantity)).toBe(0);
      expect(beforeSpec.stock_status).toBe('OUTBOUND');

      await reloadDemoPage(page);
      const detail = await openOutboundDetail(page, order.order_id);
      await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已出库');
      await expect(detail.getByTestId('prewarehouse-outbound-detail-origin')).toContainText('日需送货');
      await expect(detail.getByTestId('prewarehouse-outbound-daily-need')).toContainText(row.pallet_no);
      await expect(detail.getByTestId('prewarehouse-outbound-daily-need')).toContainText(row.ship_no);
      await pause(page, BEAT.result);
      await takeScreenshot(page, '04-linked-need.png');

      const withdrawOpen = detail.getByTestId('prewarehouse-outbound-withdraw-open');
      await expect(withdrawOpen).toBeVisible({ timeout: 20_000 });
      await demoClick(page, withdrawOpen);
      const withdrawDialog = page.getByRole('dialog').last();
      await expect(withdrawDialog).toContainText('撤回入库');
      await expect(withdrawDialog).toContainText('整单全部已出数量撤回');
      const targetInput = withdrawDialog.locator('#prewarehouse-outbound-withdraw-target-0');
      await expect(targetInput).toHaveValue(row.storage_location);
      await pause(page, BEAT.result);
      await takeScreenshot(page, '04-withdraw-dialog.png');
      const explicitTarget = `LOC-B-RET-${batch.tag}`;
      await demoFill(page, targetInput, explicitTarget, { charDelay: 45 });
      const reason = `F228 演示签收前整单撤回-${batch.tag}`;
      await demoFill(page, withdrawDialog.locator('#prewarehouse-outbound-withdraw-reason'), reason, {
        charDelay: 45,
      });
      await pause(page, 2400);
      await demoClick(page, page.getByTestId('prewarehouse-outbound-withdraw-submit'), { after: 1300 });
      await expect.poll(async () => (await getOrder(api, order.order_id)).withdrawn, { timeout: 20_000 }).toBe(true);
      const withdrawn = await getOrder(api, order.order_id);
      expect(withdrawn.withdrawn).toBe(true);
      expect(withdrawn.withdraw_reason).toBe(reason);
      expect(withdrawn.withdrawn_by).toBe('demo_shipyard_admin');
      expect(withdrawn.withdrawal.released_daily_need_ids).toContain(need.id);
      expect(withdrawn.withdrawal.items).toHaveLength(1);
      expect(numeric(withdrawn.withdrawal.items[0].quantity)).toBe(3);
      expect(withdrawn.withdrawal.items[0].to_location).toBe(explicitTarget);
      expect(withdrawn.confirmations).toHaveLength(1);

      await expect(detail.getByTestId('prewarehouse-outbound-withdrawn-badge')).toBeVisible({ timeout: 20_000 });
      await expect(detail.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
      for (const id of [
        'prewarehouse-outbound-load-open',
        'prewarehouse-outbound-unload-open',
        'prewarehouse-outbound-shipment-create-open',
        'prewarehouse-outbound-handover-create-open',
        'prewarehouse-outbound-signoff-create-open',
      ]) {
        await expect(detail.getByTestId(id)).toHaveCount(0);
      }
      await pause(page, 1600);
      const history = detail.getByTestId('prewarehouse-outbound-withdrawal-history');
      await history.scrollIntoViewIfNeeded();
      await expect(history).toContainText(reason);
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawn-badge')).toContainText('已撤回入库');
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawal-item').first()).toContainText(explicitTarget);
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawal-released-need')).toContainText(need.id);
      await expect(detail.getByTestId('prewarehouse-outbound-confirmation')).toHaveCount(1);
      await pause(page, BEAT.result + 1600);
      await takeScreenshot(page, '04-withdrawn-detail.png');

      const afterWithdraw = await dailySummary(managerApi, WAREHOUSE_ID);
      expect(delta(afterWithdraw.approved_outbound_progress.UNLINKED, base.approved_outbound_progress.UNLINKED)).toBe(1);
      const releasedNeed = await getDailyNeed(managerApi, need.id);
      expect(releasedNeed.application_status).toBe('APPROVED');
      expect(releasedNeed.outbound_order_id).toBeNull();
      expect(releasedNeed.outbound_logistics_status).toBeNull();
      const afterObject = await getStockObject(api, WAREHOUSE_ID, batch.import_id, row.pallet_no);
      const afterSpec = specOf(afterObject, row.material_spec);
      expect(numeric(afterSpec.actual_quantity)).toBe(3);
      expect(numeric(afterSpec.outbound_quantity)).toBe(0);
      expect(numeric(afterSpec.withdrawn_quantity)).toBe(3);
      expect(numeric(afterSpec.remaining_quantity)).toBe(3);
      expect(afterSpec.stock_status).toBe('IN_STOCK');
      expect(afterSpec.receipts[0].actual_storage_location).toBe(row.storage_location);
      expect(afterObject.actual_storage_locations).toEqual([explicitTarget]);
      batch.orders.b = {
        ...order,
        withdrawal: withdrawn.withdrawal,
        inventory: {
          actual: afterSpec.actual_quantity,
          outbound: afterSpec.outbound_quantity,
          withdrawn: afterSpec.withdrawn_quantity,
          remaining: afterSpec.remaining_quantity,
          stock_status: afterSpec.stock_status,
          current_location: explicitTarget,
          original_location: row.storage_location,
        },
      };
      batch.daily_needs.b_after_withdraw = releasedNeed;
      batch.steps.push({ name: 'main-b-withdrawn', at: new Date().toISOString() });
      writeDemoBatch(batch);

      await demoGoto(page, '/shipyard-prewarehouse/daily-needs');
      await expect(page.getByTestId('daily-needs-page')).toBeVisible();
      await demoFill(page, page.getByTestId('daily-needs-filter-ship-no'), row.ship_no, { charDelay: 35 });
      await demoFill(page, page.getByTestId('daily-needs-filter-pallet-no'), row.pallet_no, { charDelay: 35 });
      await demoClick(page, page.getByTestId('daily-needs-filter-submit'));
      const needRow = page.getByTestId(`daily-need-row-${need.id}`);
      await expect(needRow).toBeVisible({ timeout: 20_000 });
      await expect(needRow).toContainText('已同意');
      await expect(needRow).not.toContainText(order.order_id);
      await pause(page, BEAT.result);
      await takeScreenshot(page, '04-need-released.png');

      await demoGoto(page, '/shipyard-prewarehouse/locations');
      await expect(page.getByTestId('prewarehouse-locations-page')).toBeVisible();
      await demoFill(page, page.locator('#prewarehouse-instock-keyword'), row.pallet_no, { charDelay: 40 });
      await page.keyboard.press('Enter');
      await pause(page, BEAT.after + 500);
      const rowLocator = page.locator('.data-table tbody tr').filter({ hasText: row.pallet_no });
      await expect(rowLocator).toBeVisible({ timeout: 20_000 });
      await expect(rowLocator).toContainText(explicitTarget);
      await pause(page, 2400);
      await demoClick(page, rowLocator.getByRole('button', { name: '查看详情', exact: true }), { after: 1300 });
      const stockDialog = page.getByRole('dialog');
      await expect(stockDialog).toBeVisible();
      await expect(stockDialog.getByTestId('prewarehouse-instock-receipt')).toContainText(row.storage_location);
      await pause(page, BEAT.result);
      await takeScreenshot(page, '04-stock-restored.png');
      await closeTopDialog(page);

      await demoGoto(page, '/shipyard-prewarehouse/outbound');
      await expect(page.getByTestId('prewarehouse-outbound-page')).toBeVisible();
      const signedDetail = await openOutboundDetail(page, batch.orders.a.order_id);
      await expect(signedDetail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已签收');
      await expect(signedDetail.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
      await expect(signedDetail.getByTestId('prewarehouse-outbound-signoff-void-open')).toHaveCount(0);
      await pause(page, 5600);
      await takeScreenshot(page, '04-signed-still-sealed.png');

      await showCard(page, {
        eyebrow: '04 本章结果',
        title: '签收前整单撤回：库存恢复 · 日需释放 · 历史保留',
        lines: [
          `当前库位 ${explicitTarget}；原始实收库位 ${row.storage_location} 不变`,
          '已签收单仍然封口，无撤回 / 撤销入口',
        ],
        hold: 3200,
      });
      await finishChapter({
        context,
        page,
        number: '04',
        title: '签收前整单撤回',
        file: '04-withdraw-before-sign.webm',
        startedAt,
        batch,
        accounts: ['demo_shipyard_admin', 'demo_shipyard_manager（API 审批）'],
        preconditions: [
          '已批准日需、关联出库单、整托确认通过真实 API 完成',
          'F213 撤回浮窗、库存/日需页面回查、已签收单只读均为网页真实操作',
        ],
      });
    } finally {
      await api.dispose().catch(() => {});
      await managerApi.dispose().catch(() => {});
    }
  });

  test('F228-05 首页报表 / 厂家档案 / 关键 CSV 导出', async ({ browser }) => {
    test.setTimeout(900_000);
    const startedAt = Date.now();
    const batch = readDemoBatch();
    const { context, page } = await openDemoPage(browser);
    const api = await createApi('admin');
    try {
      const adminState = await loginState('admin');
      await applySession(context, adminState);
      await demoGoto(page, '/shipyard-prewarehouse/home');
      await showCard(page, {
        eyebrow: '05 / 05',
        title: '首页报表 · 厂家档案 · 导出',
        lines: [
          'F220 首页报表：四组卡 / 按船 / 库位 / 异常',
          'F222 厂家档案：新增 → 编辑 → 停用',
          'F215 / F216 / F218：真实下载 CSV 并核对关键表头',
        ],
        hold: 3600,
      });
      await pause(page, 500);

      const report = await reportOverview(api, WAREHOUSE_ID);
      const base = batch.base_report;
      expect(delta(report.today.outbound.confirmed_order_count, base.today.outbound.confirmed_order_count)).toBe(2);
      expect(delta(report.today.outbound.confirmed_quantity_total, base.today.outbound.confirmed_quantity_total)).toBe(8);
      expect(delta(report.today.outbound.withdrawn_quantity_total, base.today.outbound.withdrawn_quantity_total)).toBe(3);
      expect(delta(report.today.outbound.net_quantity_total, base.today.outbound.net_quantity_total)).toBe(5);
      expect(delta(report.today.signed.signed_order_count, base.today.signed.signed_order_count)).toBe(1);
      const shipStock = report.stock_by_ship.find((item) => item.ship_no === batch.ship_no);
      expect(shipStock, '报表按船汇总应包含本批唯一船号').toBeTruthy();
      expect(shipStock.object_count).toBe(4);
      expect(numeric(shipStock.actual_quantity_total)).toBe(14);
      expect(numeric(shipStock.outbound_quantity_total)).toBe(5);
      expect(numeric(shipStock.withdrawn_quantity_total)).toBe(3);
      expect(numeric(shipStock.remaining_quantity_total)).toBe(9);

      const reportSection = page.getByTestId('home-reports-overview-section');
      await expect(reportSection).toBeVisible({ timeout: 20_000 });
      await expect(reportSection.getByTestId('home-reports-response-date')).toBeVisible({ timeout: 20_000 });
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await expect(reportSection.getByTestId('home-reports-stock-by-ship')).toContainText(batch.ship_no, {
        timeout: 20_000,
      });
      const newLocationK = batch.locations.k.current;
      await expect(reportSection.getByTestId('home-reports-locations')).toContainText(newLocationK);
      await expect(reportSection.getByTestId('home-reports-signed-signed-order-count-value')).toHaveText(
        String(report.today.signed.signed_order_count),
      );
      await pause(page, 3000);
      await slowScrollY(page, { steps: 10, delay: 420 });
      await reportSection.getByTestId('home-reports-stock-by-ship').scrollIntoViewIfNeeded();
      await pause(page, 3600);
      await takeScreenshot(page, '05-report-by-ship.png');
      await reportSection.getByTestId('home-reports-locations').scrollIntoViewIfNeeded();
      await pause(page, 3000);
      await reportSection.getByTestId('home-reports-exceptions').scrollIntoViewIfNeeded();
      await pause(page, 3000);
      await takeScreenshot(page, '05-report-exceptions.png');

      const dateInput = reportSection.getByTestId('home-reports-date-input');
      await spotlight(page, dateInput);
      await pause(page, BEAT.before);
      await dateInput.fill(report.date);
      await pause(page, 1000);
      await demoClick(page, reportSection.getByTestId('home-reports-date-apply'));
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await pause(page, 1600);
      await demoClick(page, reportSection.getByTestId('home-reports-date-clear'));
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await demoClick(page, reportSection.getByTestId('home-reports-refresh'), { after: 1400 });
      await expect(reportSection.getByTestId('home-reports-loading')).toHaveCount(0, { timeout: 20_000 });
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await pause(page, 1600);

      await demoGoto(page, '/shipyard-prewarehouse/manufacturers');
      await expect(page.getByTestId('manufacturers-page')).toBeVisible();
      await caption(page, '厂家档案 F222', ['新增 → 编辑 → 停用（停用记录保留，不删除）'], 2400);
      const manufacturerName = `F228演示厂家-${batch.tag}`;
      await demoFill(page, page.getByTestId('manufacturers-search-input'), manufacturerName, { charDelay: 35 });
      await demoClick(page, page.getByTestId('manufacturers-search-submit'));
      await expect(page.getByTestId('manufacturers-empty')).toBeVisible({ timeout: 20_000 });
      await demoClick(page, page.getByTestId('manufacturers-create'));
      await expect(page.getByTestId('manufacturers-form')).toBeVisible();
      await demoFill(page, page.getByTestId('manufacturers-field-name'), manufacturerName, { charDelay: 35 });
      await demoFill(page, page.getByTestId('manufacturers-field-contact_name'), '演示联系人甲', { charDelay: 60 });
      await demoFill(page, page.getByTestId('manufacturers-field-phone'), '13800000010', { charDelay: 60 });
      await demoFill(page, page.getByTestId('manufacturers-field-address'), '演示地址（纯测试数据）', { charDelay: 50 });
      await pause(page, 1800);
      await demoClick(page, page.getByTestId('manufacturers-save'), { after: 1300 });
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId('manufacturers-notice')).toContainText('已新增');
      const createdList = await rawOk(
        await api.rawGet(`${PRE}/manufacturers?include_inactive=1&q=${encodeURIComponent(manufacturerName)}`),
        '查询新建厂家',
      );
      expect(createdList.items).toHaveLength(1);
      const manufacturer = createdList.items[0];
      expect(manufacturer.name).toBe(manufacturerName);
      expect(manufacturer.is_active).toBe(true);
      await pause(page, 2600);
      await demoFill(page, page.getByTestId('manufacturers-search-input'), manufacturerName, { charDelay: 35 });
      await demoClick(page, page.getByTestId('manufacturers-search-submit'));
      await expect(page.getByTestId(`manufacturer-name-${manufacturer.manufacturer_id}`)).toBeVisible({
        timeout: 20_000,
      });
      await pause(page, 2000);
      await demoClick(page, page.getByTestId(`manufacturer-edit-${manufacturer.manufacturer_id}`));
      await expect(page.getByTestId('manufacturers-form')).toBeVisible();
      await demoFill(page, page.getByTestId('manufacturers-field-contact_name'), '演示联系人乙', { charDelay: 60 });
      await demoFill(page, page.getByTestId('manufacturers-field-phone'), '13800000011', { charDelay: 60 });
      await pause(page, 1400);
      await demoClick(page, page.getByTestId('manufacturers-save'), { after: 1200 });
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId('manufacturers-notice')).toContainText('已更新');
      await demoFill(page, page.getByTestId('manufacturers-search-input'), manufacturerName, { charDelay: 35 });
      await demoClick(page, page.getByTestId('manufacturers-search-submit'));
      await demoClick(page, page.getByTestId(`manufacturer-edit-${manufacturer.manufacturer_id}`));
      await expect(page.getByTestId('manufacturers-form')).toBeVisible();
      await demoClick(page, page.getByTestId('manufacturers-field-is_active'), { after: 900 });
      await pause(page, 1400);
      await demoClick(page, page.getByTestId('manufacturers-save'), { after: 1200 });
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId('manufacturers-notice')).toContainText('已更新');
      await demoClick(page, page.getByTestId('manufacturers-include-inactive'), { after: 900 });
      await demoFill(page, page.getByTestId('manufacturers-search-input'), manufacturerName, { charDelay: 35 });
      await demoClick(page, page.getByTestId('manufacturers-search-submit'));
      await expect(page.getByTestId(`manufacturer-status-${manufacturer.manufacturer_id}`)).toContainText('停用', {
        timeout: 20_000,
      });
      await pause(page, BEAT.result);
      await takeScreenshot(page, '05-manufacturer-disabled.png');
      const finalList = await rawOk(
        await api.rawGet(`${PRE}/manufacturers?include_inactive=1&q=${encodeURIComponent(manufacturerName)}`),
        '查询停用厂家',
      );
      const finalManufacturer = finalList.items[0];
      expect(finalManufacturer.contact_name).toBe('演示联系人乙');
      expect(finalManufacturer.is_active).toBe(false);
      batch.manufacturer = finalManufacturer;
      batch.report = {
        date: report.date,
        today: report.today,
        stock_by_ship: report.stock_by_ship,
      };
      writeDemoBatch(batch);

      await demoGoto(page, '/shipyard-prewarehouse');
      await expect(
        page.locator('.data-table tbody tr').filter({ hasText: batch.rows.a.pallet_no }),
      ).toBeVisible({ timeout: 20_000 });
      await pause(page, 1200);
      const groupsDownload = await demoDownload(page, page.getByTestId('prewarehouse-pallet-groups-export'));
      const groupsCsv = csvText(groupsDownload.buffer);
      for (const key of batch.order) expect(groupsCsv).toContain(batch.rows[key].pallet_no);
      await caption(
        page,
        '到货托盘组导出（CSV）',
        [`文件：${groupsDownload.fileName}`, '已核对：本批 4 个托盘均在文件中'],
        3400,
      );

      await demoGoto(page, '/shipyard-prewarehouse/daily-needs');
      await demoFill(page, page.getByTestId('daily-needs-filter-ship-no'), batch.ship_no, { charDelay: 35 });
      await demoClick(page, page.getByTestId('daily-needs-filter-submit'));
      await expect(page.getByTestId(`daily-need-row-${batch.daily_need_ids.d1}`)).toBeVisible({
        timeout: 20_000,
      });
      await pause(page, 1600);
      const dailyDownload = await demoDownload(page, page.getByTestId('daily-needs-export'));
      const dailyCsv = csvObjects(dailyDownload.buffer);
      expect(dailyCsv.header.length).toBe(26);
      for (const title of ['工程号', '现场状态', '申请人', '配送资源1', '配送员1', '确认状态']) {
        expect(dailyCsv.header).toContain(title);
      }
      expect(dailyCsv.body.some((cells) => cells.includes(batch.daily_rows.d1.pallet_no))).toBe(true);
      await caption(
        page,
        '日需表导出（CSV）',
        [
          `文件：${dailyDownload.fileName}`,
          `列数：${dailyCsv.header.length}（21 个客户列 + 系统列）`,
          `关键表头：${dailyCsv.header.slice(0, 6).join(' / ')} …`,
        ],
        4000,
      );

      await demoGoto(page, '/shipyard-prewarehouse/outbound');
      await expect(page.getByTestId('prewarehouse-outbound-page')).toBeVisible();
      await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20_000 });
      await pause(page, 1400);
      const outboundDownload = await demoDownload(page, page.getByTestId('prewarehouse-outbound-export'));
      const outboundCsv = csvText(outboundDownload.buffer);
      expect(outboundCsv).toContain(batch.orders.a.order_id);
      expect(outboundCsv).toContain(batch.orders.b.order_id);
      expect(outboundCsv).toContain(batch.orders.b.source_document_no);
      await caption(
        page,
        '出库单导出（CSV）',
        [`文件：${outboundDownload.fileName}`, '已核对：本批已签收单与已撤回单均在文件中'],
        3600,
      );
      await showCard(page, {
        eyebrow: '05 本章结果',
        title: '报表 / 厂家档案 / 导出',
        lines: [
          `按船汇总：实收 14 · 净已出 5 · 撤回 3 · 剩余 9（船号 ${batch.ship_no}）`,
          '厂家新增 → 编辑 → 停用；真实 CSV 文件关键表头与内容已核对',
        ],
        hold: 3600,
      });
      await finishChapter({
        context,
        page,
        number: '05',
        title: '报表厂家档案与导出',
        file: '05-reports-manufacturers-exports.webm',
        startedAt,
        batch,
        accounts: ['demo_shipyard_admin'],
        preconditions: ['厂家、报表与导出均为网页真实操作；CSV 由浏览器真实下载后核对'],
      });
    } finally {
      await api.dispose().catch(() => {});
    }
  });
});

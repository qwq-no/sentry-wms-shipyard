import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import { loginAs } from './fixtures.js';
import {
  PRE,
  REPO_ROOT,
  WAREHOUSE_ID,
  buildBatchXlsx,
  clickDownload,
  createApprovedDailyNeed,
  createOrder,
  csvRows,
  csvText,
  dailySummary,
  emptyState,
  findOrderBySource,
  getDailyNeed,
  getOrder,
  getStockObject,
  gotoPath,
  listStock,
  loginManager,
  makeBatch,
  openOutboundDetail,
  openOutboundPage,
  rawOk,
  rawStatus,
  readBatch,
  recordState,
  reportOverview,
  shanghaiDateTime,
  specOf,
  step,
  stockByPallet,
  uploadAndConfirmPallet,
  writeBatch,
  writeState,
  xlsxMime,
} from './prewarehouse-full-chain.helpers.js';
test.use({ video: 'on' });

const EVIDENCE_DIR = path.join(REPO_ROOT, 'docs/evidence/223');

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
  const rows = csvRows(buffer).map(parseCsvLine);
  const [header, ...body] = rows;
  return { header, body };
}

function numeric(value) {
  return Number(value);
}

function delta(current, base) {
  return numeric(current) - numeric(base);
}

async function uploadInboundManifest(page, batch) {
  const buffer = buildBatchXlsx(batch);
  await gotoPath(page, '/shipyard-prewarehouse');
  await page.getByRole('button', { name: '导入交货明细', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('#prewarehouse-import-file').setInputFiles({
    name: batch.file_name,
    mimeType: xlsxMime(),
    buffer,
  });
  await expect(dialog.getByTestId('prewarehouse-import-file-name')).toHaveText(batch.file_name);
  await dialog.getByRole('button', { name: '导入', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const notice = page.getByTestId('prewarehouse-import-notice');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('4 个托盘组、4 条物资');
  return buffer;
}

function registerPayload(row, quantity = row.quantity) {
  return {
    entry_mode: 'PALLET',
    ship_no: row.ship_no,
    pallet_no: row.pallet_no,
    reported_quantity: quantity,
    allocations: [{
      target_kind: 'PALLET',
      pallet_no: row.pallet_no,
      material_spec: row.material_spec,
      actual_quantity: quantity,
      actual_storage_location: row.storage_location,
    }],
  };
}

test.describe.configure({ mode: 'serial' });

test.describe('F223 前置仓全链路真实 E2E（DEMO-QD）', () => {
  test('F223-01 导入→清点实收→在库/详情/库位筛选/原件与导入记录导出', async ({ page }) => {
    test.setTimeout(240_000);
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    writeState(emptyState());
    const batch = makeBatch();
    writeBatch(batch);
    const api = await createApi('admin');
    let importRecord;
    try {
      await loginManager(page);
      const uploadedBuffer = await uploadInboundManifest(page, batch);
      const imports = await rawOk(
        await api.rawGet(`${PRE}/imports?warehouse_id=${WAREHOUSE_ID}&limit=50&offset=0&q=${encodeURIComponent(batch.tag)}`),
        '入库导入记录列表',
      );
      expect(imports.total).toBe(1);
      importRecord = imports.items[0];
      expect(importRecord.source_file_name).toBe(batch.file_name);
      expect(importRecord.accepted_row_count).toBe(4);
      expect(importRecord.pallet_group_count).toBe(4);
      expect(importRecord.item_count).toBe(4);

      // The arrival page's import history section fetched once on mount and
      // does not auto-refresh after a new upload; reload the real page so the
      // newly committed import row is visible for original/CSV download.
      await page.reload();
      await page.locator('nav.sidebar').waitFor({ state: 'visible' });
      const section = page.getByTestId('prewarehouse-inbound-imports-section');
      await expect(section).toBeVisible();
      await expect(section.getByTestId(`prewarehouse-inbound-import-download-${importRecord.import_id}`)).toBeVisible();
      const original = await clickDownload(page, `prewarehouse-inbound-import-download-${importRecord.import_id}`);
      expect(original.fileName).toBe(batch.file_name);
      expect(original.buffer.equals(uploadedBuffer), '原件下载应与上传字节完全一致').toBe(true);
      const importCsvDownload = await clickDownload(page, 'prewarehouse-inbound-imports-export');
      const importCsv = csvText(importCsvDownload.buffer);
      expect(importCsv).toContain(batch.file_name);
      expect(importCsv).toContain(importRecord.import_id);
    } finally {
      await api.dispose();
    }

    const api2 = await createApi('admin');
    let sessionId;
    try {
      const opened = await rawStatus(
        await api2.rawPost(`${PRE}/drawing-counting/sessions`, {
          warehouse_id: WAREHOUSE_ID,
          delivery_note_no: batch.delivery_note_no,
        }),
        201,
        '打开清点会话',
      );
      sessionId = opened.session.session_id;
      for (const key of batch.order) {
        const row = batch.rows[key];
        await rawStatus(
          await api2.rawPost(
            `${PRE}/drawing-counting/sessions/${sessionId}/registrations`,
            registerPayload(row),
          ),
          201,
          `清点登记 ${key}`,
        );
      }
      const closed = await rawOk(
        await api2.rawPost(`${PRE}/drawing-counting/sessions/${sessionId}/close`, {}),
        '关闭清点会话',
      );
      expect(closed.session.status).toBe('CLOSED');

      const objects = await listStock(api2, WAREHOUSE_ID, importRecord.import_id);
      expect(objects).toHaveLength(4);
      batch.import_id = importRecord.import_id;
      batch.source_file_sha256 = null;
      batch.drawing_session_id = sessionId;
      batch.objects = {};
      for (const key of batch.order) {
        const row = batch.rows[key];
        const object = stockByPallet(objects, row.pallet_no);
        batch.objects[key] = object.object_id;
        expect(object.object_type).toBe('PALLET');
        expect(object.ship_no).toBe(row.ship_no);
        expect(object.actual_storage_locations).toEqual([row.storage_location]);
        expect(numeric(object.actual_quantity_total)).toBe(numeric(row.quantity));
        expect(numeric(object.remaining_quantity_total)).toBe(numeric(row.quantity));
        expect(numeric(object.outbound_quantity_total)).toBe(0);
        const spec = specOf(object, row.material_spec);
        expect(numeric(spec.actual_quantity)).toBe(numeric(row.quantity));
        expect(numeric(spec.remaining_quantity)).toBe(numeric(row.quantity));
        expect(numeric(spec.outbound_quantity)).toBe(0);
        expect(numeric(spec.withdrawn_quantity)).toBe(0);
        expect(spec.stock_status).toBe('IN_STOCK');
        expect(spec.receipts).toHaveLength(1);
        expect(spec.receipts[0].actual_storage_location).toBe(row.storage_location);
        expect(spec.receipts[0].delivery_note_no).toBe(row.delivery_note_no);
      }
      batch.base_report = await reportOverview(api2, WAREHOUSE_ID);
      batch.base_daily_summary = await dailySummary(api2, WAREHOUSE_ID);
      batch.steps.push({ name: 'receipts-created', at: new Date().toISOString() });
      writeBatch(batch);

      // 在库真实页面：关键字、详情、库位卡片筛选、导入筛选均操作一次。
      await gotoPath(page, '/shipyard-prewarehouse/locations');
      await expect(page.getByTestId('prewarehouse-locations-page')).toBeVisible();
      await page.locator('#prewarehouse-instock-keyword').fill(batch.tag);
      await page.locator('#prewarehouse-instock-keyword').press('Enter');
      const rowA = page.locator('.data-table tbody tr').filter({ hasText: batch.rows.a.pallet_no });
      await expect(rowA).toBeVisible({ timeout: 20_000 });
      const rowB = page.locator('.data-table tbody tr').filter({ hasText: batch.rows.b.pallet_no });
      await expect(rowB).toBeVisible();
      await expect(page.locator('[data-testid="prewarehouse-location-card"]').filter({ hasText: batch.rows.a.storage_location })).toBeVisible();
      await page.locator('[data-testid="prewarehouse-location-card"]').filter({ hasText: batch.rows.a.storage_location }).click();
      await expect(page.locator('.data-table tbody tr').filter({ hasText: batch.rows.b.pallet_no })).toHaveCount(0, { timeout: 20_000 });
      await expect(rowA).toBeVisible();
      await rowA.getByRole('button', { name: '查看详情', exact: true }).click();
      const detailDialog = page.getByRole('dialog');
      await expect(detailDialog).toBeVisible();
      await expect(detailDialog.getByTestId('prewarehouse-instock-receipt')).toContainText(batch.rows.a.storage_location);
      await expect(detailDialog.getByTestId('prewarehouse-instock-receipt')).toContainText(batch.delivery_note_no);
      await expect(detailDialog.getByTestId('prewarehouse-instock-specification')).toContainText(batch.rows.a.material_spec);
      await expect(detailDialog.getByTestId('prewarehouse-instock-source-row').first()).toBeVisible();
      await detailDialog.getByRole('button', { name: '关闭', exact: true }).last().click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.getByRole('button', { name: '清除全部筛选', exact: true }).click();
      await expect(page.getByTestId('prewarehouse-instock-empty')).toHaveCount(0);

      await page.screenshot({ path: path.join(EVIDENCE_DIR, '223-web-instock.png'), fullPage: true });
      recordState((state) => {
        state.tests['F223-01'] = 'passed';
        state.batch = { tag: batch.tag, import_id: batch.import_id };
      });
    } finally {
      await api2.dispose();
    }
  });

  test('F223-02 网页主链 A：真实建单→确认→装车→发运→交接→签收封口', async ({ page }) => {
    test.setTimeout(240_000);
    const batch = readBatch();
    const row = batch.rows.a;
    const api = await createApi('admin');
    try {
      await loginManager(page);
      await openOutboundPage(page);
      await page.getByTestId('prewarehouse-outbound-create-button').click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('新建手工出库单');
      const sourceNo = `FC-A-UI-${batch.tag}`;
      await dialog.locator('#prewarehouse-outbound-source-document').fill(sourceNo);
      await dialog.locator('#prewarehouse-outbound-ship-0').fill(row.ship_no);
      await dialog.locator('#prewarehouse-outbound-pallet-0').fill(row.pallet_no);
      await dialog.locator('#prewarehouse-outbound-spec-0').fill(row.material_spec);
      await dialog.locator('#prewarehouse-outbound-quantity-0').fill(row.quantity);
      await dialog.getByRole('button', { name: '创建出库单', exact: true }).click();
      // Creating an order closes the form and immediately opens its detail
      // modal, so wait for that real detail instead of "no dialog".
      await expect(page.getByTestId('prewarehouse-outbound-detail-summary')).toContainText(sourceNo, { timeout: 20_000 });
      const found = await findOrderBySource(api, WAREHOUSE_ID, sourceNo);
      const order = {
        order_id: found.order_id,
        line_id: found.lines[0].line_id,
        source_document_no: sourceNo,
      };
      expect(found.status).toBe('PENDING');
      expect(found.origin_type).toBe('PICKUP');
      const detail = await openOutboundDetail(page, order.order_id);
      await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText(sourceNo);
      await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('待出库');

      const { confirmed } = await uploadAndConfirmPallet(api, order, 'a');
      expect(confirmed.fulfillment_status ?? confirmed.status).toBe('COMPLETED');
      order.confirmation_id = confirmed.confirmations[0].record_id;
      order.confirmed_at = confirmed.confirmations[0].created_at;
      const detailAfterConfirm = await openOutboundDetail(page, order.order_id);
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已出库');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-confirmations')).toContainText('demo_shipyard_admin');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-detail-confirmations')).toContainText(shanghaiDateTime(order.confirmed_at));

      // 装车（UI 操作，之后以 API + 页面回读双重核对操作人与时间）。
      await detailAfterConfirm.getByTestId('prewarehouse-outbound-load-open').click();
      await page.locator('#prewarehouse-outbound-loading-action-input').fill(`FC-装车-${batch.tag}`);
      await page.getByTestId('prewarehouse-outbound-loading-action-submit').click();
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 }).toBe('LOADED');
      const afterLoad = await getOrder(api, order.order_id);
      expect(afterLoad.loading.loaded_by).toBe('demo_shipyard_admin');
      expect(afterLoad.loading.loaded_at).toBeTruthy();
      expect(afterLoad.loading.notes).toBe(`FC-装车-${batch.tag}`);
      order.loading = afterLoad.loading;
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-current-loading')).toContainText('demo_shipyard_admin');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-current-loading')).toContainText(shanghaiDateTime(afterLoad.loading.loaded_at));

      // 发运。
      await detailAfterConfirm.getByTestId('prewarehouse-outbound-shipment-create-open').click();
      await page.locator('#prewarehouse-outbound-logistics-notes').fill(`FC-发运-${batch.tag}`);
      await page.getByTestId('prewarehouse-outbound-logistics-action-submit').click();
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 }).toBe('SHIPPED');
      const afterShipment = await getOrder(api, order.order_id);
      expect(afterShipment.shipment.confirmed_by).toBe('demo_shipyard_admin');
      expect(afterShipment.shipment.confirmed_at).toBeTruthy();
      expect(afterShipment.shipment.notes).toBe(`FC-发运-${batch.tag}`);
      order.shipment = afterShipment.shipment;
      await expect(page.getByRole('dialog').last()).toContainText('已发运');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-shipment-history-item').first()).toContainText('demo_shipyard_admin');
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-shipment-history-item').first()).toContainText(shanghaiDateTime(afterShipment.shipment.confirmed_at));

      // 交接。
      const handoverParty = `FC交接方-${batch.tag}`;
      await detailAfterConfirm.getByTestId('prewarehouse-outbound-handover-create-open').click();
      await page.locator('#prewarehouse-outbound-logistics-counterparty').fill(handoverParty);
      await page.locator('#prewarehouse-outbound-logistics-notes').fill(`FC-交接-${batch.tag}`);
      await page.getByTestId('prewarehouse-outbound-logistics-action-submit').click();
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 }).toBe('HANDED_OVER');
      const afterHandover = await getOrder(api, order.order_id);
      expect(afterHandover.handover.confirmed_by).toBe('demo_shipyard_admin');
      expect(afterHandover.handover.confirmed_at).toBeTruthy();
      expect(afterHandover.handover.counterparty).toBe(handoverParty);
      order.handover = afterHandover.handover;
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-handover-history-item').first()).toContainText(handoverParty);
      await expect(detailAfterConfirm.getByTestId('prewarehouse-outbound-handover-history-item').first()).toContainText(shanghaiDateTime(afterHandover.handover.confirmed_at));

      // 签收（封口）。
      const signParty = `FC签收方-${batch.tag}`;
      await detailAfterConfirm.getByTestId('prewarehouse-outbound-signoff-create-open').click();
      await page.locator('#prewarehouse-outbound-logistics-counterparty').fill(signParty);
      await page.locator('#prewarehouse-outbound-logistics-notes').fill(`FC-签收-${batch.tag}`);
      await page.getByTestId('prewarehouse-outbound-logistics-action-submit').click();
      await expect.poll(async () => (await getOrder(api, order.order_id)).logistics_status, { timeout: 20_000 }).toBe('SIGNED');
      const signed = await getOrder(api, order.order_id);
      expect(signed.signoff.confirmed_by).toBe('demo_shipyard_admin');
      expect(signed.signoff.confirmed_at).toBeTruthy();
      expect(signed.signoff.counterparty).toBe(signParty);
      expect(signed.signoff_history.filter((item) => !item.voided_at)).toHaveLength(1);
      expect(signed.shipment_history).toHaveLength(1);
      expect(signed.handover_history).toHaveLength(1);
      expect(signed.confirmations).toHaveLength(1);
      order.signoff = signed.signoff;

      const finalDetail = await openOutboundDetail(page, order.order_id);
      await expect(finalDetail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已签收');
      await expect(finalDetail.getByTestId('prewarehouse-outbound-withdraw-open')).toHaveCount(0);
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
        await expect(finalDetail.getByTestId(id)).toHaveCount(0);
      }
      await expect(finalDetail.getByTestId('prewarehouse-outbound-loading-history-item').first()).toBeVisible();
      await expect(finalDetail.getByTestId('prewarehouse-outbound-signoff-history-item').first()).toContainText(signParty);
      await expect(finalDetail.getByTestId('prewarehouse-outbound-signoff-history-item').first()).toContainText('demo_shipyard_admin');
      await expect(finalDetail.getByTestId('prewarehouse-outbound-signoff-history-item').first()).toContainText(shanghaiDateTime(signed.signoff.confirmed_at));

      const voidSignoff = await api.rawJson('POST', `${PRE}/outbound-orders/${order.order_id}/signoff/void`, { reason: 'F223 签收封口验证' });
      expect(voidSignoff.status).toBe(409);
      expect(voidSignoff.body.reason).toBe('SIGNED_IS_FINAL');
      const withdrawSigned = await api.rawPost(`${PRE}/outbound-orders/${order.order_id}/withdraw`, {
        client_request_id: `FC-signed-withdraw-${Date.now()}`,
        reason: 'F223 签收后撤回应被拒绝',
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
      expect(numeric(spec.receipts[0].actual_quantity)).toBe(5);
      expect(spec.stock_status).toBe('OUTBOUND');
      batch.orders.a = order;
      batch.orders.a.final = signed;
      batch.orders.a.inventory = {
        actual: spec.actual_quantity,
        outbound: spec.outbound_quantity,
        withdrawn: spec.withdrawn_quantity,
        remaining: spec.remaining_quantity,
        stock_status: spec.stock_status,
      };
      step(batch, 'main-a-signed', { order_id: order.order_id });
      await page.screenshot({ path: path.join(EVIDENCE_DIR, '223-web-signed-detail.png'), fullPage: true });
      recordState((state) => { state.tests['F223-02'] = 'passed'; });
    } finally {
      await api.dispose();
    }
  });

  test('F223-03 网页主链 B：日需/出库确认→浮窗整单撤回→库存恢复/日需释放/只读', async ({ page }) => {
    test.setTimeout(240_000);
    const batch = readBatch();
    const row = batch.rows.b;
    const api = await createApi('admin');
    const managerApi = await createApi('manager');
    try {
      const base = batch.base_daily_summary;
      const approvedSummary = await dailySummary(managerApi, WAREHOUSE_ID);
      const need = await createApprovedDailyNeed(managerApi, batch, 'b');
      batch.daily_needs.b = need;
      const afterApprove = await dailySummary(managerApi, WAREHOUSE_ID);
      expect(delta(afterApprove.total, approvedSummary.total)).toBe(1);
      expect(delta(afterApprove.application_status.APPROVED, approvedSummary.application_status.APPROVED)).toBe(1);
      expect(delta(afterApprove.approved_outbound_progress.UNLINKED, approvedSummary.approved_outbound_progress.UNLINKED)).toBe(1);
      writeBatch(batch);

      const order = await createOrder(api, batch, 'b', { sourceSuffix: batch.tag, dailyNeedIds: [need.id] });
      expect(order.created.origin_type).toBe('DAILY_DELIVERY');
      expect(order.created.status).toBe('PENDING');
      expect(order.created.daily_need_count).toBe(1);
      expect(order.created.daily_needs[0].id).toBe(need.id);

      const { confirmed } = await uploadAndConfirmPallet(api, order, 'b');
      order.confirmation_id = confirmed.confirmations[0].record_id;
      order.confirmed_at = confirmed.confirmations[0].created_at;
      batch.orders.b = order;
      writeBatch(batch);
      const afterConfirm = await dailySummary(managerApi, WAREHOUSE_ID);
      expect(delta(afterConfirm.approved_outbound_progress.COMPLETED_NOT_LOADED, base.approved_outbound_progress.COMPLETED_NOT_LOADED)).toBe(1);
      expect(delta(afterConfirm.approved_outbound_progress.UNLINKED, base.approved_outbound_progress.UNLINKED)).toBe(0);
      const linkedNeed = await getDailyNeed(managerApi, need.id);
      expect(linkedNeed.outbound_order_id).toBe(order.order_id);
      expect(linkedNeed.outbound_logistics_status).toBe('NOT_LOADED');

      const beforeWithdrawObject = await getStockObject(api, WAREHOUSE_ID, batch.import_id, row.pallet_no);
      const beforeSpec = specOf(beforeWithdrawObject, row.material_spec);
      expect(numeric(beforeSpec.actual_quantity)).toBe(3);
      expect(numeric(beforeSpec.outbound_quantity)).toBe(3);
      expect(numeric(beforeSpec.remaining_quantity)).toBe(0);
      expect(beforeSpec.stock_status).toBe('OUTBOUND');

      await loginManager(page);
      const detail = await openOutboundDetail(page, order.order_id);
      await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText('已出库');
      await expect(detail.getByTestId('prewarehouse-outbound-detail-origin')).toContainText('日需送货');
      await expect(detail.getByTestId('prewarehouse-outbound-daily-need')).toContainText(row.pallet_no);
      await expect(detail.getByTestId('prewarehouse-outbound-daily-need')).toContainText(row.ship_no);
      const withdrawOpen = detail.getByTestId('prewarehouse-outbound-withdraw-open');
      await expect(withdrawOpen).toBeVisible();
      await withdrawOpen.click();
      const withdrawDialog = page.getByRole('dialog').last();
      await expect(withdrawDialog).toContainText('撤回入库');
      await expect(withdrawDialog).toContainText('整单全部已出数量撤回');
      const targetInput = withdrawDialog.locator('#prewarehouse-outbound-withdraw-target-0');
      await expect(targetInput).toHaveValue(row.storage_location);
      const explicitTarget = `LOC-B-RET-${batch.tag}`;
      await targetInput.fill(explicitTarget);
      const reason = `F223 演示签收前整单撤回-${batch.tag}`;
      await withdrawDialog.locator('#prewarehouse-outbound-withdraw-reason').fill(reason);
      await page.getByTestId('prewarehouse-outbound-withdraw-submit').click();
      await expect.poll(async () => (await getOrder(api, order.order_id)).withdrawn, { timeout: 20_000 }).toBe(true);
      const withdrawn = await getOrder(api, order.order_id);
      expect(withdrawn.order_id).toBe(order.order_id);
      expect(withdrawn.status).toBe('COMPLETED');
      expect(withdrawn.withdrawn).toBe(true);
      expect(withdrawn.withdraw_reason).toBe(reason);
      expect(withdrawn.withdrawn_by).toBe('demo_shipyard_admin');
      expect(withdrawn.withdrawn_at).toBeTruthy();
      expect(withdrawn.withdrawal.released_daily_need_ids).toContain(need.id);
      expect(withdrawn.withdrawal.items).toHaveLength(1);
      expect(withdrawn.withdrawal.items[0].object_id).toBe(batch.objects.b);
      expect(withdrawn.withdrawal.items[0].material_spec).toBe(row.material_spec);
      expect(numeric(withdrawn.withdrawal.items[0].quantity)).toBe(3);
      expect(withdrawn.withdrawal.items[0].source_locations).toEqual([row.storage_location]);
      expect(withdrawn.withdrawal.items[0].to_location).toBe(explicitTarget);
      expect(withdrawn.confirmations).toHaveLength(1);
      expect(withdrawn.allocations[0].source_locations).toEqual([row.storage_location]);
      expect(withdrawn.daily_need_count).toBe(1);

      await expect(detail.getByTestId('prewarehouse-outbound-withdrawn-badge')).toBeVisible({ timeout: 20_000 });
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawal-history')).toContainText(reason);
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawn-badge')).toContainText('已撤回入库');
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawal-item').first()).toContainText(explicitTarget);
      await expect(detail.getByTestId('prewarehouse-outbound-withdrawal-released-need')).toContainText(need.id);
      await expect(detail.getByTestId('prewarehouse-outbound-confirmation')).toHaveCount(1);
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

      const afterWithdraw = await dailySummary(managerApi, WAREHOUSE_ID);
      expect(delta(afterWithdraw.approved_outbound_progress.UNLINKED, base.approved_outbound_progress.UNLINKED)).toBe(1);
      expect(delta(afterWithdraw.approved_outbound_progress.COMPLETED_NOT_LOADED, base.approved_outbound_progress.COMPLETED_NOT_LOADED)).toBe(0);
      expect(delta(afterWithdraw.application_status.APPROVED, base.application_status.APPROVED)).toBe(1);
      const releasedNeed = await getDailyNeed(managerApi, need.id);
      expect(releasedNeed.application_status).toBe('APPROVED');
      expect(releasedNeed.outbound_order_id).toBeNull();
      expect(releasedNeed.outbound_order_status).toBeNull();
      expect(releasedNeed.outbound_logistics_status).toBeNull();
      expect(releasedNeed.outbound_signed_at).toBeNull();

      const afterObject = await getStockObject(api, WAREHOUSE_ID, batch.import_id, row.pallet_no);
      const afterSpec = specOf(afterObject, row.material_spec);
      expect(numeric(afterSpec.actual_quantity)).toBe(3);
      expect(numeric(afterSpec.outbound_quantity)).toBe(0);
      expect(numeric(afterSpec.withdrawn_quantity)).toBe(3);
      expect(numeric(afterSpec.remaining_quantity)).toBe(3);
      expect(afterSpec.stock_status).toBe('IN_STOCK');
      expect(numeric(afterSpec.receipts[0].actual_quantity)).toBe(3);
      expect(afterSpec.receipts[0].actual_storage_location).toBe(row.storage_location);
      expect(afterObject.actual_storage_locations).toEqual([explicitTarget]);

      // 日需页同一单回查：仍在，已批准，不再挂旧出库单。
      await gotoPath(page, '/shipyard-prewarehouse/daily-needs');
      await expect(page.getByTestId('daily-needs-page')).toBeVisible();
      await page.getByTestId('daily-needs-filter-ship-no').fill(row.ship_no);
      await page.getByTestId('daily-needs-filter-pallet-no').fill(row.pallet_no);
      await page.getByTestId('daily-needs-filter-submit').click();
      const needRow = page.getByTestId(`daily-need-row-${need.id}`);
      await expect(needRow).toBeVisible({ timeout: 20_000 });
      await expect(needRow).toContainText('已同意');
      await expect(needRow).not.toContainText(order.order_id);

      batch.orders.b = { ...order, withdrawal: withdrawn.withdrawal, inventory: {
        actual: afterSpec.actual_quantity,
        outbound: afterSpec.outbound_quantity,
        withdrawn: afterSpec.withdrawn_quantity,
        remaining: afterSpec.remaining_quantity,
        stock_status: afterSpec.stock_status,
        current_location: explicitTarget,
        original_location: row.storage_location,
      } };
      batch.daily_needs.b_after_withdraw = releasedNeed;
      step(batch, 'main-b-withdrawn', { order_id: order.order_id, need_id: need.id });
      await page.screenshot({ path: path.join(EVIDENCE_DIR, '223-web-daily-needs-released.png'), fullPage: true });
      recordState((state) => { state.tests['F223-03'] = 'passed'; });
    } finally {
      await api.dispose();
      await managerApi.dispose();
    }
  });

  test('F223-04 其余真实页面：移库/各列表导出/首页报表/厂家档案/角色与导航，并留下小程序初始单', async ({ page }) => {
    test.setTimeout(300_000);
    const batch = readBatch();
    const api = await createApi('admin');
    try {
      await loginManager(page);

      // F208 移库：真实 UI 提交，之后在详情/列表/导出中核对当前与原始库位。
      const rowK = batch.rows.k;
      const newLocationK = `LOC-K-NEW-${batch.tag}`;
      await gotoPath(page, '/shipyard-prewarehouse/locations');
      await page.locator('#prewarehouse-instock-keyword').fill(rowK.pallet_no);
      await page.locator('#prewarehouse-instock-keyword').press('Enter');
      const rowKLocator = page.locator('.data-table tbody tr').filter({ hasText: rowK.pallet_no });
      await expect(rowKLocator).toBeVisible({ timeout: 20_000 });
      await rowKLocator.getByTestId('prewarehouse-row-move').click();
      const moveForm = page.getByTestId('prewarehouse-move-form');
      await expect(moveForm).toBeVisible();
      await page.locator('#prewarehouse-move-target').fill(newLocationK);
      await page.locator('#prewarehouse-move-note').fill(`F223 演示移库-${batch.tag}`);
      await page.getByTestId('prewarehouse-move-submit').click();
      await expect(page.getByTestId('prewarehouse-move-success')).toBeVisible({ timeout: 20_000 });
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      const movedObject = await getStockObject(api, WAREHOUSE_ID, batch.import_id, rowK.pallet_no);
      const movedSpec = specOf(movedObject, rowK.material_spec);
      expect(movedObject.actual_storage_locations).toEqual([newLocationK]);
      expect(movedSpec.receipts[0].actual_storage_location).toBe(rowK.storage_location);
      expect(numeric(movedSpec.remaining_quantity)).toBe(2);
      await expect(page.locator('.data-table tbody tr').filter({ hasText: rowK.pallet_no })).toContainText(newLocationK);

      // F215 在库新筛选导出：BOM、固定 17 列、当前库位与原始库位都在同一行。
      const stockCsvDownload = await clickDownload(page, 'prewarehouse-instock-export');
      const stockCsv = csvObjects(stockCsvDownload.buffer);
      expect(stockCsv.header).toEqual([
        '仓库ID', '对象ID', '对象类型', '船号', '托盘号', '图号', '物资名称', '物资规格',
        '实收数量', '已出数量', '撤回数量', '剩余数量', '库存状态', '当前库位',
        '原始实收库位', '送货单号', '导入ID',
      ]);
      const movedRow = stockCsv.body.find((cells) => cells[4] === rowK.pallet_no);
      expect(movedRow, '在库 CSV 应含本批移库对象').toBeTruthy();
      expect(movedRow[0]).toBe('3');
      expect(movedRow[2]).toBe('PALLET');
      expect(movedRow[4]).toBe(rowK.pallet_no);
      expect(movedRow[7]).toBe(rowK.material_spec);
      expect(numeric(movedRow[8])).toBe(2);
      expect(numeric(movedRow[11])).toBe(2);
      expect(movedRow[12]).toBe('IN_STOCK');
      expect(movedRow[13]).toBe(newLocationK);
      expect(movedRow[14]).toBe(rowK.storage_location);
      expect(movedRow[15]).toBe(batch.delivery_note_no);
      expect(movedRow[16]).toBe(batch.import_id);
      batch.locations.k = { original: rowK.storage_location, current: newLocationK };

      // F216 日需导出（当前筛选命中撤回释放的日需）。
      await gotoPath(page, '/shipyard-prewarehouse/daily-needs');
      const rowB = batch.rows.b;
      await page.getByTestId('daily-needs-filter-ship-no').fill(rowB.ship_no);
      await page.getByTestId('daily-needs-filter-pallet-no').fill(rowB.pallet_no);
      await page.getByTestId('daily-needs-filter-submit').click();
      const needId = batch.daily_needs.b.id;
      await expect(page.getByTestId(`daily-need-row-${needId}`)).toBeVisible({ timeout: 20_000 });
      const dailyCsv = csvText((await clickDownload(page, 'daily-needs-export')).buffer);
      expect(dailyCsv).toContain(rowB.pallet_no);
      expect(dailyCsv).toContain(rowB.ship_no);

      // F216 出库单导出。
      await openOutboundPage(page);
      const outboundCsv = csvText((await clickDownload(page, 'prewarehouse-outbound-export')).buffer);
      expect(outboundCsv).toContain(batch.orders.a.order_id);
      expect(outboundCsv).toContain(batch.orders.b.order_id);
      expect(outboundCsv).toContain(batch.orders.b.source_document_no);

      // F216 入库异常导出（本批无异常，仍需真实下载带 BOM 的 CSV）。
      await gotoPath(page, '/shipyard-prewarehouse/inbound-exceptions');
      await expect(page.getByTestId('inbound-exceptions-page')).toBeVisible();
      await expect(page.getByTestId('inbound-exceptions-loading')).toHaveCount(0, { timeout: 20_000 });
      const exceptionCsv = csvText((await clickDownload(page, 'inbound-exceptions-export')).buffer);
      expect(exceptionCsv.split(/\r?\n/)[0].length).toBeGreaterThan(0);

      // F216 到货托盘组导出：本批 4 个托盘均在。
      await gotoPath(page, '/shipyard-prewarehouse');
      await expect(page.locator('.data-table tbody tr').filter({ hasText: batch.rows.a.pallet_no })).toBeVisible({ timeout: 20_000 });
      const groupsCsv = csvText((await clickDownload(page, 'prewarehouse-pallet-groups-export')).buffer);
      for (const key of batch.order) expect(groupsCsv).toContain(batch.rows[key].pallet_no);

      // F216 出库导入记录导出（本批无出库导入，真实空表下载）。
      await openOutboundPage(page);
      await page.getByTestId('prewarehouse-outbound-imports-toggle').click();
      await expect(page.getByTestId('prewarehouse-outbound-imports')).toBeVisible({ timeout: 20_000 });
      const outboundImportCsv = csvText((await clickDownload(page, 'prewarehouse-outbound-imports-export')).buffer);
      expect(outboundImportCsv.split(/\r?\n/)[0].length).toBeGreaterThan(0);

      // 为小程序留下同一批的已确认（COMPLETED / 未装车）订单 M，现场继续装车→签收。
      const orderM = await createOrder(api, batch, 'm', { sourceSuffix: batch.tag });
      const { confirmed: confirmedM } = await uploadAndConfirmPallet(api, orderM, 'm');
      orderM.confirmation_id = confirmedM.confirmations[0].record_id;
      orderM.confirmed_at = confirmedM.confirmations[0].created_at;
      expect(confirmedM.status).toBe('COMPLETED');
      expect(confirmedM.loading_status).toBe('NOT_LOADED');
      expect(confirmedM.logistics_status).toBe('NOT_LOADED');
      batch.orders.m = orderM;

      // F220 首页报表：API 精确对账 + 页面日期/四组卡/按船/库位/异常/刷新。
      const report = await reportOverview(api, WAREHOUSE_ID);
      const base = batch.base_report;
      expect(delta(report.today.outbound.confirmed_order_count, base.today.outbound.confirmed_order_count)).toBe(3);
      expect(delta(report.today.outbound.confirmed_quantity_total, base.today.outbound.confirmed_quantity_total)).toBe(12);
      expect(delta(report.today.outbound.withdrawn_quantity_total, base.today.outbound.withdrawn_quantity_total)).toBe(3);
      expect(delta(report.today.outbound.net_quantity_total, base.today.outbound.net_quantity_total)).toBe(9);
      expect(delta(report.today.signed.signed_order_count, base.today.signed.signed_order_count)).toBe(1);
      const shipStock = report.stock_by_ship.find((item) => item.ship_no === batch.ship_no);
      expect(shipStock, '报表按船汇总应包含本批唯一船号').toBeTruthy();
      expect(shipStock.object_count).toBe(4);
      expect(numeric(shipStock.actual_quantity_total)).toBe(14);
      expect(numeric(shipStock.outbound_quantity_total)).toBe(9);
      expect(numeric(shipStock.withdrawn_quantity_total)).toBe(3);
      expect(numeric(shipStock.remaining_quantity_total)).toBe(5);

      await gotoPath(page, '/shipyard-prewarehouse/home');
      const reportSection = page.getByTestId('home-reports-overview-section');
      await expect(reportSection).toBeVisible({ timeout: 20_000 });
      await expect(reportSection.getByTestId('home-reports-response-date')).toBeVisible({ timeout: 20_000 });
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await expect(reportSection.getByTestId('home-reports-stock-by-ship')).toContainText(batch.ship_no);
      await expect(reportSection.getByTestId('home-reports-locations')).toContainText(newLocationK);
      await expect(reportSection.getByTestId('home-reports-today-inbound')).toBeVisible();
      await expect(reportSection.getByTestId('home-reports-today-counting')).toBeVisible();
      await expect(reportSection.getByTestId('home-reports-today-outbound')).toBeVisible();
      await expect(reportSection.getByTestId('home-reports-today-signed')).toBeVisible();
      await expect(reportSection.getByTestId('home-reports-exceptions')).toBeVisible();
      await expect(reportSection.getByTestId('home-reports-signed-signed-order-count-value')).toHaveText(String(report.today.signed.signed_order_count));
      await reportSection.getByTestId('home-reports-date-input').fill(report.date);
      await reportSection.getByTestId('home-reports-date-apply').click();
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await reportSection.getByTestId('home-reports-date-clear').click();
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);
      await reportSection.getByTestId('home-reports-refresh').click();
      await expect(reportSection.getByTestId('home-reports-loading')).toHaveCount(0, { timeout: 20_000 });
      await expect(reportSection.getByTestId('home-reports-response-date')).toHaveText(report.date);

      // F222 厂家档案：真实新增→编辑→停用，最终停用记录保留为演示。
      const manufacturerName = `F223演示厂家-${batch.tag}`;
      await gotoPath(page, '/shipyard-prewarehouse/manufacturers');
      await expect(page.getByTestId('manufacturers-page')).toBeVisible();
      await page.getByTestId('manufacturers-search-input').fill(manufacturerName);
      await page.getByTestId('manufacturers-search-submit').click();
      await expect(page.getByTestId('manufacturers-empty')).toBeVisible({ timeout: 20_000 });
      await page.getByTestId('manufacturers-create').click();
      const form = page.getByTestId('manufacturers-form');
      await expect(form).toBeVisible();
      await page.getByTestId('manufacturers-field-name').fill(manufacturerName);
      await page.getByTestId('manufacturers-field-contact_name').fill('演示联系人甲');
      await page.getByTestId('manufacturers-field-phone').fill('13800000001');
      await page.getByTestId('manufacturers-field-address').fill('演示地址（纯测试数据）');
      await page.getByTestId('manufacturers-save').click();
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId('manufacturers-notice')).toContainText('已新增');
      const listAfterCreate = await rawOk(
        await api.rawGet(`${PRE}/manufacturers?include_inactive=1&q=${encodeURIComponent(manufacturerName)}`),
        '查询新建厂家',
      );
      expect(listAfterCreate.items).toHaveLength(1);
      const manufacturer = listAfterCreate.items[0];
      expect(manufacturer.name).toBe(manufacturerName);
      expect(manufacturer.is_active).toBe(true);
      await page.getByTestId('manufacturers-search-input').fill(manufacturerName);
      await page.getByTestId('manufacturers-search-submit').click();
      await expect(page.getByTestId(`manufacturer-name-${manufacturer.manufacturer_id}`)).toBeVisible({ timeout: 20_000 });
      await page.getByTestId(`manufacturer-edit-${manufacturer.manufacturer_id}`).click();
      await expect(page.getByTestId('manufacturers-form')).toBeVisible();
      await page.getByTestId('manufacturers-field-contact_name').fill('演示联系人乙');
      await page.getByTestId('manufacturers-field-phone').fill('13800000002');
      await page.getByTestId('manufacturers-save').click();
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId('manufacturers-notice')).toContainText('已更新');
      await page.getByTestId('manufacturers-search-input').fill(manufacturerName);
      await page.getByTestId('manufacturers-search-submit').click();
      await page.getByTestId(`manufacturer-edit-${manufacturer.manufacturer_id}`).click();
      await expect(page.getByTestId('manufacturers-form')).toBeVisible();
      await page.getByTestId('manufacturers-field-is_active').uncheck();
      await page.getByTestId('manufacturers-save').click();
      await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 20_000 });
      await expect(page.getByTestId('manufacturers-notice')).toContainText('已更新');
      await page.getByTestId('manufacturers-include-inactive').check();
      await page.getByTestId('manufacturers-search-input').fill(manufacturerName);
      await page.getByTestId('manufacturers-search-submit').click();
      await expect(page.getByTestId(`manufacturer-status-${manufacturer.manufacturer_id}`)).toContainText('停用', { timeout: 20_000 });
      const listAfterDisable = await rawOk(
        await api.rawGet(`${PRE}/manufacturers?include_inactive=1&q=${encodeURIComponent(manufacturerName)}`),
        '查询停用厂家',
      );
      const finalManufacturer = listAfterDisable.items[0];
      expect(finalManufacturer.name).toBe(manufacturerName);
      expect(finalManufacturer.contact_name).toBe('演示联系人乙');
      expect(finalManufacturer.phone).toBe('13800000002');
      expect(finalManufacturer.is_active).toBe(false);
      batch.manufacturer = finalManufacturer;
      batch.report = { date: report.date, today: report.today, stock_by_ship: report.stock_by_ship };

      // 基础导航：从侧栏实际点击首页与厂家档案。
      const homeLink = page.getByRole('link', { name: '前置仓首页', exact: true });
      if (await homeLink.isVisible().catch(() => false)) {
        await homeLink.click();
        await expect(page).toHaveURL(/\/shipyard-prewarehouse\/home$/);
      }
      const manufacturerLink = page.getByRole('link', { name: '厂家档案', exact: true });
      if (await manufacturerLink.isVisible().catch(() => false)) {
        await manufacturerLink.click();
        await expect(page).toHaveURL(/\/shipyard-prewarehouse\/manufacturers$/);
      }

      // 角色冒烟：VIEWER 可读厂家档案但无写入口，直接访问页面也只读/无权限提示；API 写为 403。
      const viewerApi = await createApi('viewer');
      try {
        const viewerRead = await viewerApi.rawGet(`${PRE}/manufacturers?include_inactive=1`);
        expect(viewerRead.status).toBe(200);
        expect(Array.isArray(viewerRead.body.items)).toBe(true);
        const viewerWrite = await viewerApi.rawPost(`${PRE}/manufacturers`, { name: `F223不应写入-${batch.tag}` });
        expect(viewerWrite.status).toBe(403);
        const viewerMove = await viewerApi.rawPost(`${PRE}/in-stock-objects/${encodeURIComponent(batch.objects.k)}/moves`, {
          to_location: `F223不应移动-${batch.tag}`,
          note: 'viewer 403',
        });
        expect(viewerMove.status).toBe(403);
      } finally {
        await viewerApi.dispose();
      }
      await loginAs(page, 'viewer');
      await gotoPath(page, '/shipyard-prewarehouse/manufacturers');
      // A VIEWER without shipyard-settings is redirected away from the route
      // (or, if granted the page key later, sees the local no-access panel).
      // Either way there must be no manufacturer write entry.
      await expect.poll(async () => {
        if (await page.getByTestId('manufacturers-no-access').isVisible().catch(() => false)) return 'no-access';
        const pathname = new URL(page.url()).pathname;
        return pathname === '/shipyard-prewarehouse/manufacturers' ? 'manufacturers-page' : 'redirected';
      }, { timeout: 20_000 }).not.toBe('manufacturers-page');
      await expect(page.getByTestId('manufacturers-create')).toHaveCount(0);
      await expect(page.getByTestId('manufacturer-edit-' + manufacturer.manufacturer_id)).toHaveCount(0);

      await page.screenshot({ path: path.join(EVIDENCE_DIR, '223-web-viewer-no-access.png'), fullPage: true });
      step(batch, 'web-smoke-complete', { order_m_id: orderM.order_id });
      recordState((state) => {
        state.tests['F223-04'] = 'passed';
        state.manufacturer = { id: finalManufacturer.manufacturer_id, name: manufacturerName, is_active: false };
        state.mini_initial_order = { order_id: orderM.order_id, source_document_no: orderM.source_document_no, status: 'COMPLETED', logistics_status: 'NOT_LOADED' };
      });
    } finally {
      await api.dispose();
    }
  });
});

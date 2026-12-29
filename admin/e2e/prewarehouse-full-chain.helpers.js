import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import {
  FIXTURES,
  PNG_MIME,
  XLSX_MIME,
  buildInboundXlsx,
  readFixture,
  uniqueTag,
} from './prewarehouse-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');
export const BATCH_FILE = path.join(REPO_ROOT, '.run/e2e-full-chain/batch.json');
export const STATE_FILE = path.join(REPO_ROOT, '.run/e2e-full-chain/results.json');
export const PRE = '/shipyard/prewarehouse';
export const WAREHOUSE_ID = 3;
export const WAREHOUSE_CODE = 'DEMO-QD';

export const HEADERS = [
  '工程号（船号）', '托盘号', '托盘描述', '图号', '物资名称', '单位', '重量(kg)',
  '到货数量', '送货单号', 'PO号', 'PO行号', '改单号', '供应商', '收货日期',
  '存放位置', '备注',
];

export function emptyState() {
  return {
    started_at: new Date().toISOString(),
    warehouse_id: WAREHOUSE_ID,
    warehouse_code: WAREHOUSE_CODE,
    tests: {},
    defects: [],
    console_errors: [],
  };
}

export function readBatch() {
  return JSON.parse(fs.readFileSync(BATCH_FILE, 'utf8'));
}

export function writeBatch(batch) {
  fs.mkdirSync(path.dirname(BATCH_FILE), { recursive: true });
  fs.writeFileSync(BATCH_FILE, `${JSON.stringify(batch, null, 2)}\n`);
}

export function updateBatch(patch) {
  const current = fs.existsSync(BATCH_FILE) ? readBatch() : {};
  const next = { ...current, ...patch };
  writeBatch(next);
  return next;
}

export function readState() {
  if (!fs.existsSync(STATE_FILE)) return emptyState();
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

export function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

export function recordState(mutator) {
  const state = readState();
  mutator(state);
  writeState(state);
  return state;
}

export function makeBatch() {
  const tag = uniqueTag('fc').toUpperCase();
  const ship = `H-${tag}`;
  const note = `DN-${tag}`;
  const make = (key, pallet, drawing, item, spec, qty, location) => ({
    key,
    ship_no: ship,
    pallet_no: `P-${key}-${tag}`,
    // For pre-warehouse pallet groups the imported "托盘描述" column is the
    // candidate material_spec bucket, so both names intentionally match.
    description: spec,
    drawing_no: `D-${key}-${tag}`,
    item_name: `${item}-${tag}`,
    material_spec: spec,
    unit: '件',
    quantity: String(qty),
    delivery_note_no: note,
    storage_location: location,
    purchase_order_no: `PO-${key}-${tag}`,
    change_order_no: `CO-${key}-${tag}`,
    supplier: `演示供应商-${tag}`,
    received_date: '2026-12-29',
    remark: `FC演示批次-${tag}-${key}`,
  });
  const rows = {
    a: make('A', null, 'D-A', '物资甲', `规格-A-${tag}`, 5, `LOC-A-${tag}`),
    b: make('B', null, 'D-B', '物资乙', `规格-B-${tag}`, 3, `LOC-B-${tag}`),
    m: make('M', null, 'D-M', '物资丙', `规格-M-${tag}`, 4, `LOC-M-${tag}`),
    k: make('K', null, 'D-K', '移库物资', `规格-K-${tag}`, 2, `LOC-K-${tag}`),
  };
  return {
    tag,
    created_at: new Date().toISOString(),
    warehouse_id: WAREHOUSE_ID,
    warehouse_code: WAREHOUSE_CODE,
    ship_no: ship,
    delivery_note_no: note,
    file_name: `F223全链路演示-${tag}.xlsx`,
    rows,
    order: ['a', 'b', 'm', 'k'],
    base_report: null,
    base_daily_summary: null,
    manufacturer: null,
    orders: {},
    daily_needs: {},
    locations: {},
    steps: [],
  };
}

export function batchToXlsxRows(batch) {
  return [
    HEADERS,
    ...batch.order.map((key) => {
      const row = batch.rows[key];
      return [
        row.ship_no, row.pallet_no, row.description, row.drawing_no, row.item_name,
        row.unit, row.quantity, row.quantity, row.delivery_note_no,
        row.purchase_order_no, '1', row.change_order_no, row.supplier,
        row.received_date, row.storage_location, row.remark,
      ];
    }),
  ];
}

export function buildBatchXlsx(batch) {
  return buildInboundXlsx(batchToXlsxRows(batch), 'F223全链路演示');
}

export function localReceiptRow(row, index) {
  return [
    row.ship_no, row.pallet_no, row.description, row.drawing_no, row.item_name,
    row.unit, row.quantity, row.quantity, row.delivery_note_no,
    row.purchase_order_no, String(index), row.change_order_no, row.supplier,
    row.received_date, row.storage_location, row.remark,
  ];
}

export function step(batch, name, data = {}) {
  const next = { ...batch, steps: [...(batch.steps || []), { name, at: new Date().toISOString(), ...data }] };
  writeBatch(next);
  return next;
}

export async function addWarehouseInitScript(page, warehouseId = WAREHOUSE_ID) {
  await page.addInitScript((id) => {
    try {
      window.sessionStorage.setItem('sentry_warehouse_id', String(id));
    } catch {
      // about:blank before the app origin has no storage; the script also
      // runs again for the real page document.
    }
  }, warehouseId);
}

export async function loginManager(page, warehouseId = WAREHOUSE_ID) {
  await addWarehouseInitScript(page, warehouseId);
  // Only ADMIN receives the complete /admin/warehouses list; the manager's
  // login-only fallback in the existing SPA is narrowed to primary warehouse
  // id 1, so DEMO-QD (3) must be operated in the browser by the demo admin.
  // Daily-need approval still uses the real SHIPYARD_MANAGER API account.
  await loginAs(page, 'admin');
  await expect(page.locator('.topbar-breadcrumb span.topbar-wh-picker')).toContainText(WAREHOUSE_CODE);
}

export async function gotoPath(page, route) {
  await page.goto(route);
  await page.locator('nav.sidebar').waitFor({ state: 'visible' });
}

export async function rawOk(response, label) {
  expect(response.status, `${label}: ${response.text.slice(0, 800)}`).toBeLessThan(300);
  return response.body;
}

export async function rawStatus(response, status, label) {
  expect(response.status, `${label}: ${response.text.slice(0, 800)}`).toBe(status);
  return response.body;
}

export async function listStock(api, warehouseId, importId = null) {
  const base = `${PRE}/in-stock-objects?warehouse_id=${warehouseId}&limit=200&offset=0`;
  const suffix = importId ? `&import_id=${encodeURIComponent(importId)}` : '';
  const body = await rawOk(await api.rawGet(`${base}${suffix}`), '在库列表');
  return body.objects || [];
}

export function stockByPallet(objects, palletNo) {
  const found = objects.filter((item) => item.pallet_no === palletNo);
  expect(found.length, `托盘 ${palletNo} 应唯一在库对象`).toBe(1);
  return found[0];
}

export function specOf(object, materialSpec) {
  const found = (object.specifications || []).filter((item) => item.material_spec === materialSpec);
  expect(found.length, `对象 ${object.pallet_no || object.drawing_no} 规格 ${materialSpec} 应唯一`).toBe(1);
  return found[0];
}

export async function getStockObject(api, warehouseId, importId, palletNo) {
  const objects = await listStock(api, warehouseId, importId);
  const object = stockByPallet(objects, palletNo);
  const detail = await rawOk(await api.rawGet(`${PRE}/in-stock-objects/${encodeURIComponent(object.object_id)}`), '在库详情');
  if (detail && detail.object) {
    return { ...detail.object, specifications: detail.specifications || [] };
  }
  return detail;
}

export async function listOrders(api, warehouseId, limit = 200) {
  const body = await rawOk(
    await api.rawGet(`${PRE}/outbound-orders?warehouse_id=${warehouseId}&limit=${limit}&offset=0`),
    '出库单列表',
  );
  return body.orders || [];
}

export async function findOrderBySource(api, warehouseId, sourceNo) {
  const orders = await listOrders(api, warehouseId);
  const found = orders.find((order) => order.source_document_no === sourceNo);
  expect(found, `按来源单号 ${sourceNo} 找到出库单`).toBeTruthy();
  return found;
}

export async function getOrder(api, orderId) {
  return rawOk(await api.rawGet(`${PRE}/outbound-orders/${orderId}`), '出库单详情');
}

export async function createOrder(api, batch, key, { sourceSuffix, dailyNeedIds = null } = {}) {
  const row = batch.rows[key];
  const sourceNo = `FC-${key.toUpperCase()}-${sourceSuffix || batch.tag}`;
  const payload = {
    warehouse_id: WAREHOUSE_ID,
    source_document_no: sourceNo,
    lines: [{
      ship_no: row.ship_no,
      pallet_no: row.pallet_no,
      material_spec: row.material_spec,
      requested_quantity: row.quantity,
    }],
  };
  if (dailyNeedIds && dailyNeedIds.length) payload.daily_need_ids = dailyNeedIds;
  const created = await rawStatus(
    await api.rawPost(`${PRE}/outbound-orders`, payload),
    201,
    `创建出库单 ${key}`,
  );
  return {
    order_id: created.order_id,
    source_document_no: sourceNo,
    line_id: created.lines[0].line_id,
    created,
  };
}

export async function uploadAndConfirmPallet(api, order, key) {
  const photo = await rawStatus(
    await api.rawUpload(`${PRE}/outbound-orders/${order.order_id}/label-photos`, {
      file: {
        name: `F223-出库吊牌-${key}.png`,
        mimeType: PNG_MIME,
        buffer: readFixture(FIXTURES.labelImage),
      },
    }),
    201,
    `上传出库照片 ${key}`,
  );
  expect(photo.photo_id || photo.photo?.photo_id, '出库照片应返回 photo_id').toBeTruthy();
  const photoId = photo.photo_id || photo.photo.photo_id;
  const candidates = await rawOk(
    await api.rawGet(`${PRE}/outbound-orders/${order.order_id}/lines/${order.line_id}/candidates`),
    `读取出库候选 ${key}`,
  );
  expect(candidates.mode, `订单 ${key} 应走整托 PALLET 候选`).toBe('PALLET');
  expect(candidates.object_id, `订单 ${key} 整托候选应返回 object_id`).toBeTruthy();
  expect((candidates.specifications || []).length, `订单 ${key} 至少有一个候选规格`).toBeGreaterThan(0);
  const confirmed = await rawStatus(
    await api.rawPost(`${PRE}/outbound-orders/${order.order_id}/lines/${order.line_id}/confirmations`, {
      client_request_id: `FC-${key}-confirm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      label_photo_ids: [photoId],
      mode: 'PALLET',
    }),
    201,
    `确认出库 ${key}`,
  );
  expect(confirmed.order_id).toBe(order.order_id);
  expect(confirmed.status).toBe('COMPLETED');
  return { confirmed, photoId, candidates };
}

export async function orderDetail(api, orderId) {
  return getOrder(api, orderId);
}

export async function dailySummary(api, warehouseId = WAREHOUSE_ID) {
  return rawOk(
    await api.rawGet(`${PRE}/daily-needs/summary?warehouse_id=${warehouseId}`),
    '日需汇总',
  );
}

export async function reportOverview(api, warehouseId = WAREHOUSE_ID) {
  return rawOk(
    await api.rawGet(`${PRE}/reports/overview?warehouse_id=${warehouseId}`),
    '首页报表',
  );
}

export async function createApprovedDailyNeed(api, batch, key) {
  const row = batch.rows[key];
  // Delivery resources/workers are warehouse master data, not test mocks.
  const suffix = `${batch.tag}-${key}`;
  const resource = await rawStatus(
    await api.rawPost(`${PRE}/delivery-resources`, {
      warehouse_id: WAREHOUSE_ID,
      name: `演示叉车-${suffix}`,
      remark: 'F223 全链路 E2E',
      is_active: true,
    }),
    201,
    '创建配送资源',
  );
  const worker = await rawStatus(
    await api.rawPost(`${PRE}/delivery-workers`, {
      warehouse_id: WAREHOUSE_ID,
      name: `演示配送员-${suffix}`,
      remark: 'F223 全链路 E2E',
      is_active: true,
    }),
    201,
    '创建配送员',
  );
  const resourceId = resource.id || resource.resource_id;
  const workerId = worker.id || worker.worker_id;
  expect(resourceId && workerId, '配送资源/配送员应返回 id').toBeTruthy();
  const created = await rawStatus(
    await api.rawPost(`${PRE}/daily-needs`, {
      warehouse_id: WAREHOUSE_ID,
      ship_no: row.ship_no,
      pallet_no: row.pallet_no,
      section_no: `FC-${key}`,
      pallet_name: row.description,
      applicant_name: 'F223 演示申请人',
      department: '前置仓',
      delivery_address: '演示地址（纯测试数据）',
      contact_name: '演示联系人',
      contact_phone: '13800000000',
      demand_window_text: '2026-12-29 上午',
    }),
    201,
    `创建日需 ${key}`,
  );
  const needId = created.id;
  await rawOk(
    await api.rawJson('PUT', `${PRE}/daily-needs/${needId}/assignments`, {
      assignments: [{ resource_id: resourceId, worker_id: workerId }],
    }),
    '日需分配',
  );
  await rawOk(
    await api.rawPost(`${PRE}/daily-needs/${needId}/application/submit`, {}),
    '日需提交',
  );
  const approved = await rawOk(
    await api.rawPost(`${PRE}/daily-needs/${needId}/application/approve`, {
      note: 'F223 演示审批',
    }),
    '日需审批',
  );
  expect(approved.application_status).toBe('APPROVED');
  return {
    id: needId,
    resource_id: resourceId,
    worker_id: workerId,
    ship_no: row.ship_no,
    pallet_no: row.pallet_no,
  };
}

export async function getDailyNeed(api, needId) {
  return rawOk(await api.rawGet(`${PRE}/daily-needs/${needId}`), '日需详情');
}

export async function openOutboundPage(page) {
  await gotoPath(page, '/shipyard-prewarehouse/outbound');
  await expect(page.getByTestId('prewarehouse-outbound-page')).toBeVisible();
  await expect(page.locator('.data-table tbody tr').first()).toBeVisible({ timeout: 20000 });
}

export async function openOutboundDetail(page, orderId) {
  await openOutboundPage(page);
  const row = page.locator('.data-table tbody tr').filter({ hasText: orderId }).first();
  await expect(row, `出库单列表应显示订单 ${orderId}`).toBeVisible({ timeout: 20000 });
  await row.getByRole('button', { name: '查看详情', exact: true }).click();
  const detail = page.getByTestId('prewarehouse-outbound-detail');
  await expect(detail).toBeVisible();
  await expect(detail.getByTestId('prewarehouse-outbound-detail-summary')).toContainText(orderId);
  return detail;
}

export async function clickDownload(page, testId) {
  const button = page.getByTestId(testId);
  await expect(button).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    button.click(),
  ]);
  const filePath = await download.path();
  expect(filePath, `下载 ${testId} 应有本地文件`).toBeTruthy();
  return {
    fileName: download.suggestedFilename(),
    buffer: fs.readFileSync(filePath),
  };
}

export function csvText(buffer) {
  expect(buffer.length).toBeGreaterThan(3);
  expect([...buffer.subarray(0, 3)]).toEqual([0xEF, 0xBB, 0xBF]);
  return buffer.subarray(3).toString('utf8');
}

export function csvRows(buffer) {
  const text = csvText(buffer);
  return text.split(/\r?\n/).filter((line) => line.length > 0);
}

export function shanghaiDateTime(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(date).reduce((acc, part) => ({ ...acc, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`;
}

export function xlsxMime() {
  return XLSX_MIME;
}

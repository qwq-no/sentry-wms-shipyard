import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  OUTBOUND_BLOCKED_FIXTURE,
  OUTBOUND_FIXTURE,
  addHandover,
  createConfirmableManifest,
  createLoadedOrderFixture,
  createManualManifest,
  createShortageOrder,
  ensureUploadedFixtureManifest,
  firstActiveBinding,
  uniqueKey,
} from './outbound-helpers.js';

// B89 E group (正式出库 O01–O10). Fixtures are created through the public HTTP
// API, then the action under test is performed through the real UI and read
// back through the API. run.ps1 restores the dev database after the run.
test.describe.configure({ mode: 'serial' });

const OUTBOUND_LINK = '船厂正式出库';
const CONFIRM_BUTTON = '确认并生成正式出库单';
const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/98',
);

function sectionByHeading(page, name) {
  return page
    .getByRole('heading', { name, exact: true })
    .locator('xpath=ancestor::section[1]');
}

function modalWithTitle(page, title) {
  return page.locator('.modal').filter({
    has: page.getByRole('heading', { name: title, exact: true }),
  });
}

async function openOutbound(page) {
  await page.getByRole('link', { name: OUTBOUND_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-outbound$/);
  await expect(
    page.getByRole('heading', { name: '导入正式出库清单', exact: true }),
  ).toBeVisible();
}

async function openManifestPreview(page, manifestNo) {
  await page.getByRole('tab', { name: '出库清单', exact: true }).click();
  const formalSection = sectionByHeading(page, '导入正式出库清单');
  const row = formalSection.locator('tbody tr').filter({ hasText: manifestNo });
  await expect(row).toBeVisible({ timeout: 20000 });
  await row.getByRole('button', { name: '查看', exact: true }).click();
  const heading = page.getByRole('heading', {
    name: `正式出库清单预览 · ${manifestNo}`,
    exact: true,
  });
  await expect(heading).toBeVisible({ timeout: 15000 });
  return heading.locator('xpath=ancestor::section[1]');
}

async function openOrderDetail(page, orderNo) {
  const existingDetail = page.getByRole('dialog', { name: /^正式出库单 · / });
  if (await existingDetail.count()) {
    await existingDetail.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(existingDetail).toHaveCount(0);
  }
  await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();
  const ordersSection = sectionByHeading(page, '正式出库任务与装车');
  const row = ordersSection.locator('tbody tr').filter({ hasText: orderNo });
  await expect(row).toBeVisible({ timeout: 20000 });
  await row.getByRole('button', { name: '查看任务', exact: true }).click();
  const heading = page.getByRole('heading', {
    name: `正式出库单 · ${orderNo}`,
    exact: true,
  });
  await expect(heading).toBeVisible({ timeout: 15000 });
  return heading.locator('xpath=ancestor::*[@role="dialog"][1]');
}

async function uploadOutboundManifestFile(page, fixturePath) {
  const input = page.locator('#shipyard-formal-outbound-file');
  await expect(input).toHaveCount(1);
  await input.setInputFiles(fixturePath);
  const responsePromise = page.waitForResponse(
    (response) => response.url().includes('/api/shipyard/outbound/formal-manifests/preview')
      && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: '识别并匹配库存', exact: true }).click();
  const response = await responsePromise;
  expect(response.ok()).toBe(true);
  return response.json();
}

function shortageLine(binding, overrides = {}) {
  return {
    ship_no: binding.ship_no,
    engineering_no: binding.engineering_no || null,
    production_drawing_no: binding.production_drawing_no || 'D-B89',
    manufacturer_name: binding.manufacturer_name || null,
    material_code: uniqueKey('MAT-NONE'),
    item_name: '不存在的物料',
    item_spec: uniqueKey('SPEC-NONE'),
    demand_quantity: '1',
    unit: '件',
    expected_pallet_count: 1,
    ...overrides,
  };
}

test('O01 手工出库清单：增删行、必填校验、提交生成 PARSED 清单', async ({ page }) => {
  const api = await createApi();
  try {
    const shipmentNo = uniqueKey('O01');
    const material = uniqueKey('MAT-O01');
    await loginAs(page, 'manager');
    await openOutbound(page);

    await page.getByRole('button', { name: '手工出库单', exact: true }).click();
    const modal = modalWithTitle(page, '新建手工出库单');
    await expect(modal).toBeVisible();

    await modal.getByRole('button', { name: '提交', exact: true }).click();
    await expect(
      modal.getByText('请填写船厂出货单号 → 补全后再提交。', { exact: true }),
    ).toBeVisible();

    await modal.getByLabel('船厂出货单号', { exact: true }).fill(shipmentNo);
    await modal.getByRole('button', { name: '添加一行', exact: true }).click();
    await expect(modal.getByLabel('船号 2', { exact: true })).toBeVisible();
    await modal.getByRole('button', { name: '删除第 2 行', exact: true }).click();
    await expect(modal.getByLabel('船号 2', { exact: true })).toHaveCount(0);

    await modal.getByRole('button', { name: '提交', exact: true }).click();
    await expect(
      modal.getByText('第 1 行：船号不能为空 → 补全后再提交。', { exact: true }),
    ).toBeVisible();

    await modal.getByLabel('船号 1', { exact: true }).fill('H9909');
    await modal.getByLabel('工程号 1', { exact: true }).fill('H9909');
    await modal.getByLabel('制作图号 1', { exact: true }).fill('D-001');
    await modal.getByLabel('厂家 1', { exact: true }).fill('测试船舶配件有限公司');
    await modal.getByLabel('物料编码 1', { exact: true }).fill(material);
    await modal.getByLabel('品名 1', { exact: true }).fill('B89 手工出库物料');
    await modal.getByLabel('规格 1', { exact: true }).fill('S-B89-O01');
    await modal.getByLabel('需求数量 1', { exact: true }).fill('1');
    await modal.getByLabel('单位 1', { exact: true }).fill('件');
    await modal.getByLabel('预计托盘数 1', { exact: true }).fill('1');
    await modal.getByRole('button', { name: '提交', exact: true }).click();

    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText('已创建。');
    const previewHeading = page.getByRole('heading', {
      name: /^正式出库清单预览 · /,
    });
    await expect(previewHeading).toBeVisible({ timeout: 15000 });
    const previewSection = previewHeading.locator('xpath=ancestor::section[1]');
    const previewRow = previewSection.locator('tbody tr').filter({
      hasText: material,
    });
    await expect(previewRow).toContainText('库存不足');

    const formalSection = sectionByHeading(page, '导入正式出库清单');
    const listRow = formalSection.locator('tbody tr').filter({
      hasText: shipmentNo,
    });
    await expect(listRow).toBeVisible();
    await expect(
      listRow.getByRole('button', { name: '查看', exact: true }),
    ).toBeVisible();

    const listResponse = await api.rawGet(
      '/shipyard/outbound/formal-manifests?warehouse_id=1',
    );
    expect(listResponse.status).toBe(200);
    const manifest = (listResponse.body?.manifests || []).find(
      (item) => item.factory_shipment_no === shipmentNo,
    );
    expect(manifest?.status).toBe('PARSED');
    expect(manifest?.line_count).toBe(1);
  } finally {
    await api.dispose();
  }
});

test('O02 正式出库清单上传：预览缺口、阻断时禁用确认并可跳转配置', async ({ page }) => {
  const api = await createApi();
  try {
    await loginAs(page, 'manager');
    await openOutbound(page);

    const normal = await uploadOutboundManifestFile(page, OUTBOUND_FIXTURE);
    const normalHeading = page.getByRole('heading', {
      name: `正式出库清单预览 · ${normal.manifest.manifest_no}`,
      exact: true,
    });
    await expect(normalHeading).toBeVisible({ timeout: 15000 });
    const normalPreview = normalHeading.locator('xpath=ancestor::section[1]');
    const normalLine = normalPreview.locator('tbody tr').filter({
      hasText: 'MAT-B89-OUT-NONE',
    });
    await expect(normalLine).toContainText('不存在的物料');
    await expect(normalLine).toContainText('库存不足');
    await expect(normalPreview.locator('.shipyard-section-heading'))
      .toContainText(/缺口 1(\.0+)?/);

    const normalDetail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${normal.manifest.manifest_id}`,
    );
    expect(normalDetail.status).toBe(200);
    const normalApiLine = normalDetail.body.lines[0];
    expect(normalApiLine.material_code).toBe('MAT-B89-OUT-NONE');
    expect(Number(normalApiLine.shortage_quantity)).toBeGreaterThan(0);
    expect(normalApiLine.match_status).toBe('SHORTAGE');

    const blocked = await uploadOutboundManifestFile(page, OUTBOUND_BLOCKED_FIXTURE);
    // F92 O02: the newly uploaded manifest must become the preview, not the
    // previously selected one.
    await expect(page.getByRole('heading', {
      name: `正式出库清单预览 · ${blocked.manifest.manifest_no}`,
      exact: true,
    })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('heading', {
      name: `正式出库清单预览 · ${normal.manifest.manifest_no}`,
      exact: true,
    })).toHaveCount(0);
    await expect(
      page.getByText('BINDING_CONFIGURATION_REQUIRED', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: CONFIRM_BUTTON, exact: true }),
    ).toBeDisabled();
    const fixLink = page.getByRole('link', {
      name: '去处理船号与区域绑定',
      exact: true,
    });
    await expect(fixLink).toBeVisible();
    await expect(fixLink).toHaveAttribute('href', '/shipyard-settings');

    const blockedDetail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${blocked.manifest.manifest_id}`,
    );
    expect(blockedDetail.status).toBe(200);
    expect(blockedDetail.body.validation.blocking_errors.length).toBeGreaterThan(0);
    expect(blockedDetail.body.validation.can_confirm).toBe(false);

    await fixLink.click();
    await expect(page).toHaveURL(/\/shipyard-settings$/);
    await expect(
      page.getByRole('heading', { name: '船号与区域配置', exact: true }),
    ).toBeVisible();
  } finally {
    await api.dispose();
  }
});

test('O03 确认出库单：生成订单与整票任务，重复确认幂等且状态冲突有提示', async ({ page }) => {
  const api = await createApi();
  try {
    const fixture = await createConfirmableManifest(api, 'O03');

    await loginAs(page, 'manager');
    await openOutbound(page);
    const preview = await openManifestPreview(page, fixture.manifestNo);
    const lineRow = preview.locator('tbody tr').filter({
      hasText: fixture.ticket.material_code,
    });
    await expect(lineRow).toBeVisible();
    await expect(lineRow).toContainText(fixture.ticket.ticket_no);
    await expect(lineRow).toContainText('可生成');

    await preview.getByRole('button', { name: CONFIRM_BUTTON, exact: true }).click();
    await expect(page.locator('.shipyard-notice')).toContainText('已生成，共');

    const manifestDetail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${fixture.manifestId}`,
    );
    expect(manifestDetail.status).toBe(200);
    expect(manifestDetail.body.manifest.status).toBe('CONFIRMED');
    const createdOrderId = manifestDetail.body.order.outbound_order_id;
    expect(createdOrderId).toBeTruthy();

    const orderDetail = await api.getOrder(createdOrderId);
    expect(orderDetail.order.status).toBe('PENDING');
    const task = orderDetail.tasks.find(
      (row) => row.ticket_id === fixture.ticket.ticket_id,
    );
    expect(task).toBeTruthy();
    expect(task.status).toBe('PENDING');

    const detailHeading = page.getByRole('heading', {
      name: `正式出库单 · ${orderDetail.order.outbound_order_no}`,
      exact: true,
    });
    await expect(detailHeading).toBeVisible({ timeout: 15000 });
    const detailSection = detailHeading.locator('xpath=ancestor::*[@role="dialog"][1]');
    const detailRow = detailSection.locator('tbody tr').filter({
      hasText: fixture.ticket.material_code,
    });
    await expect(detailRow).toContainText(fixture.ticket.material_code);
    await expect(detailRow).toContainText('待出库');
    await detailSection.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detailSection).toHaveCount(0);

    const duplicate = await api.rawPost(
      `/shipyard/outbound/formal-manifests/${fixture.manifestId}/confirm`,
      {},
    );
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.order.outbound_order_id).toBe(createdOrderId);
    const orderAfterDuplicate = await api.getOrder(createdOrderId);
    expect(orderAfterDuplicate.tasks).toHaveLength(orderDetail.tasks.length);

    const binding = await firstActiveBinding(api);
    const conflictPayload = await createManualManifest(api, {
      factoryShipmentNo: uniqueKey('O03-CONFLICT'),
      lines: [shortageLine(binding)],
    });
    const conflictId = conflictPayload.manifest.manifest_id;
    // The conflict manifest was created outside the SPA after this page
    // loaded; refresh the workspace before opening its row.
    await page.getByRole('button', { name: '刷新', exact: true }).first().click();
    const conflictPreview = await openManifestPreview(
      page,
      conflictPayload.manifest.manifest_no,
    );
    const conflictConfirm = conflictPreview.getByRole('button', {
      name: CONFIRM_BUTTON,
      exact: true,
    });
    await expect(conflictConfirm).toBeEnabled();

    const voidResponse = await api.rawPost(
      `/shipyard/outbound/formal-manifests/${conflictId}/void`,
      { reason: 'B89 O03 状态冲突夹具' },
    );
    expect(voidResponse.status).toBe(200);
    await conflictConfirm.click();
    const conflictNotice = page.locator('.shipyard-notice-error');
    await expect(conflictNotice).toBeVisible();
    await expect(conflictNotice).toContainText('状态不能生成正式出库单');

    const conflictDetail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${conflictId}`,
    );
    expect(conflictDetail.body.manifest.status).toBe('VOID');
    expect(conflictDetail.body.order).toBeNull();
  } finally {
    await api.dispose();
  }
});

test('O04 变更单：原因必填、生成子清单并支持父子跳转与关系展示', async ({ page }) => {
  const api = await createApi();
  try {
    const binding = await firstActiveBinding(api);
    const material = uniqueKey('MAT-O04');
    const payload = await createManualManifest(api, {
      factoryShipmentNo: uniqueKey('O04-PARENT'),
      lines: [shortageLine(binding, { material_code: material })],
    });
    const parentId = payload.manifest.manifest_id;
    const parentManifestNo = payload.manifest.manifest_no;
    const reason = uniqueKey('O04-REASON');

    await loginAs(page, 'manager');
    await openOutbound(page);
    const parentPreview = await openManifestPreview(page, parentManifestNo);
    await parentPreview.getByRole('button', { name: '生成变更单', exact: true }).click();
    const modal = modalWithTitle(page, '生成变更单');
    await expect(modal).toBeVisible();
    await expect(modal.getByLabel('物料编码 1', { exact: true })).toHaveValue(material);

    await modal.getByRole('button', { name: '提交变更单', exact: true }).click();
    await expect(
      modal.getByText('请填写变更原因 → 补全后再提交。', { exact: true }),
    ).toBeVisible();
    await modal.getByLabel('变更原因', { exact: true }).fill(reason);
    await modal.getByLabel('需求数量 1', { exact: true }).fill('2');
    await modal.getByRole('button', { name: '提交变更单', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText('已生成变更单');

    const parentDetail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${parentId}`,
    );
    expect(parentDetail.status).toBe(200);
    const child = parentDetail.body.change.children[0];
    expect(child).toBeTruthy();
    expect(child.change_reason).toBe(reason);
    const childId = child.manifest_id;
    const childManifestNo = child.manifest_no;

    const childHeading = page.getByRole('heading', {
      name: `正式出库清单预览 · ${childManifestNo}`,
      exact: true,
    });
    await expect(childHeading).toBeVisible({ timeout: 15000 });
    const childPreview = childHeading.locator('xpath=ancestor::section[1]');
    await expect(childPreview).toContainText(`基于 ${parentManifestNo} 生成`);
    await expect(childPreview).toContainText(reason);
    await childPreview.getByRole('button', { name: '查看原单', exact: true }).click();

    const parentHeading = page.getByRole('heading', {
      name: `正式出库清单预览 · ${parentManifestNo}`,
      exact: true,
    });
    await expect(parentHeading).toBeVisible({ timeout: 15000 });
    const parentPreviewAfter = parentHeading.locator('xpath=ancestor::section[1]');
    await expect(
      parentPreviewAfter.getByRole('heading', { name: '变更记录', exact: true }),
    ).toBeVisible();
    const childRow = parentPreviewAfter.locator('tbody tr').filter({
      hasText: childManifestNo,
    });
    await expect(childRow).toContainText(reason);
    await childRow.getByRole('button', { name: '查看', exact: true }).click();
    await expect(page.getByRole('heading', {
      name: `正式出库清单预览 · ${childManifestNo}`,
      exact: true,
    })).toBeVisible({ timeout: 15000 });

    const childDetail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${childId}`,
    );
    expect(childDetail.status).toBe(200);
    expect(childDetail.body.change.parent.manifest_no).toBe(parentManifestNo);
    expect(childDetail.body.manifest.status).toBe('PARSED');
    const parentAfter = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${parentId}`,
    );
    expect(parentAfter.body.change.children[0].manifest_no).toBe(childManifestNo);
  } finally {
    await api.dispose();
  }
});

test('O05 作废 PARSED 出库清单：原因必填后 VOID 且不再提供确认入口', async ({ page }) => {
  const api = await createApi();
  try {
    const binding = await firstActiveBinding(api);
    const payload = await createManualManifest(api, {
      factoryShipmentNo: uniqueKey('O05'),
      lines: [shortageLine(binding)],
    });
    const manifestId = payload.manifest.manifest_id;
    const manifestNo = payload.manifest.manifest_no;

    await loginAs(page, 'manager');
    await openOutbound(page);
    const formalSection = sectionByHeading(page, '导入正式出库清单');
    const row = formalSection.locator('tbody tr').filter({ hasText: manifestNo });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: '作废', exact: true }).click();
    const modal = modalWithTitle(page, '作废正式出库清单');
    await expect(modal).toBeVisible();

    await modal.getByRole('button', { name: '确认作废', exact: true }).click();
    await expect(
      modal.getByText('请填写作废原因 → 补全后再提交。', { exact: true }),
    ).toBeVisible();
    await modal.getByLabel('作废原因', { exact: true }).fill('B89 O05 作废夹具');
    await modal.getByRole('button', { name: '确认作废', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText('已作废。');

    const readback = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${manifestId}`,
    );
    expect(readback.status).toBe(200);
    expect(readback.body.manifest.status).toBe('VOID');

    const rowAfter = formalSection.locator('tbody tr').filter({ hasText: manifestNo });
    await expect(rowAfter).toContainText('已作废');
    await expect(
      rowAfter.getByRole('button', { name: '作废', exact: true }),
    ).toHaveCount(0);
    await rowAfter.getByRole('button', { name: '查看', exact: true }).click();
    const heading = page.getByRole('heading', {
      name: `正式出库清单预览 · ${manifestNo}`,
      exact: true,
    });
    await expect(heading).toBeVisible({ timeout: 15000 });
    const preview = heading.locator('xpath=ancestor::section[1]');
    await expect(
      preview.getByRole('button', { name: CONFIRM_BUTTON, exact: true }),
    ).toHaveCount(0);

    const confirmResponse = await api.rawPost(
      `/shipyard/outbound/formal-manifests/${manifestId}/confirm`,
      {},
    );
    expect(confirmResponse.status).toBe(409);
    expect(confirmResponse.body.error).toBe('outbound_manifest_state_conflict');
  } finally {
    await api.dispose();
  }
});

test('O06 订单/任务详情：行、区域、照片、交接记录与空态', async ({ page }) => {
  const api = await createApi();
  try {
    const loaded = await createLoadedOrderFixture(api, 'O06');
    const emptyOrder = await createShortageOrder(api);
    const receivedBy = uniqueKey('O06-QA');
    const note = uniqueKey('O06-NOTE');

    await loginAs(page, 'manager');
    await openOutbound(page);
    let detail = await openOrderDetail(page, loaded.orderNo);
    const apiOrder = await api.getOrder(loaded.orderId);
    const apiTask = apiOrder.tasks.find((row) => row.task_id === loaded.taskId);
    expect(apiTask?.location_path_snapshot).toBeTruthy();
    const taskRow = detail.locator('tbody tr').filter({ hasText: apiTask.material_code });
    await expect(taskRow).toBeVisible();
    await expect(taskRow).toContainText(apiTask.location_path_snapshot);
    await expect(taskRow).toContainText(apiTask.material_code);
    await expect(detail.getByText('未登记签收')).toBeVisible();
    await expect(
      detail.getByRole('heading', { name: '退回记录', exact: true }),
    ).toHaveCount(0);

    await expect(taskRow.getByRole('button', { name: /^照片 \d+$/ })).toBeVisible();
    await taskRow.getByRole('button', { name: /^照片 \d+$/ }).click();
    const photoTicketNo = apiTask.ticket_no
      || apiTask.task_no
      || apiTask.ticket_id
      || '—';
    const photoModal = modalWithTitle(page, `票货照片 · ${photoTicketNo}`);
    await expect(photoModal).toBeVisible();
    await expect(photoModal).toContainText(`票货 ${photoTicketNo} 的照片。`);
    await expect(photoModal.locator('.shipyard-photo img').first()).toBeVisible();
    await photoModal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(photoModal).toHaveCount(0);

    const handover = await addHandover(api, loaded.orderId, { receivedBy, note });
    expect(handover.handover.received_by).toBe(receivedBy);
    expect(handover.photo).toBeTruthy();

    await detail.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detail).toHaveCount(0);
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    detail = await openOrderDetail(page, loaded.orderNo);
    await expect(
      detail.getByText(new RegExp(`已签收：${receivedBy}`)),
    ).toBeVisible();
    await expect(
      detail.getByRole('heading', { name: '签收记录', exact: true }),
    ).toBeVisible();
    const handoverRow = detail.locator('tbody tr').filter({ hasText: note });
    await expect(handoverRow).toBeVisible();
    await expect(handoverRow).toContainText(receivedBy);
    await handoverRow.getByRole('button', { name: '查看', exact: true }).click();
    const handoverModal = modalWithTitle(page, `回单照片 · ${loaded.orderNo}`);
    await expect(handoverModal).toBeVisible();
    await expect(handoverModal.locator('.shipyard-photo img').first()).toBeVisible();
    await handoverModal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(handoverModal).toHaveCount(0);

    const emptyDetail = await openOrderDetail(
      page,
      emptyOrder.order.outbound_order_no,
    );
    await expect(
      emptyDetail.getByText(
        '该出库单没有整票任务：确认清单时没有可用库存，因此未生成任务。补齐库存后需重新导入并确认出库清单；如需调整现有清单，请使用「生成变更单」。',
        { exact: true },
      ),
    ).toBeVisible();
  } finally {
    await api.dispose();
  }
});

test('O07 撤销出库：OUTBOUND 任务生成 ACTIVE 撤销单并重新入库', async ({ page }) => {
  const api = await createApi();
  try {
    const loaded = await createLoadedOrderFixture(api, 'O07');
    const unload = await api.rawPost(
      `/shipyard/outbound/orders/${loaded.orderId}/unload`,
      { reason: 'B89 O07 夹具：先撤销装车' },
    );
    expect(unload.status).toBe(200);
    expect((await api.getOrder(loaded.orderId)).order.status).toBe('OUTBOUND');

    await loginAs(page, 'manager');
    await openOutbound(page);
    const detail = await openOrderDetail(page, loaded.orderNo);
    const taskRow = detail.locator('tbody tr').filter({
      hasText: loaded.beforeTicket.material_code,
    });
    await taskRow.getByRole('button', { name: '撤销出库', exact: true }).click();
    const modal = modalWithTitle(page, '撤销出库');
    await expect(modal).toBeVisible();

    await modal.getByRole('button', { name: '确认撤销', exact: true }).click();
    await expect(modal.getByText('请填写撤销原因。', { exact: true })).toBeVisible();
    const reason = uniqueKey('O07-REASON');
    await modal.getByLabel('撤销原因', { exact: true }).fill(reason);
    await modal.getByRole('button', { name: '确认撤销', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText('出库任务已撤销');
    await detail.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detail).toHaveCount(0);

    const reversedOrder = await api.getOrder(loaded.orderId);
    expect(
      reversedOrder.tasks.find((row) => row.task_id === loaded.taskId)?.status,
    ).toBe('REVERSED');
    const reversals = await api.reversalsForTask(loaded.taskId);
    expect(reversals).toHaveLength(1);
    expect(reversals[0].status).toBe('ACTIVE');
    expect(reversals[0].reason).toBe(reason);
    expect((await api.getTicket(loaded.ticketId)).status).toBe('EXCEPTION');

    await page.getByRole('tab', { name: '撤销记录', exact: true }).click();
    const reversalSection = sectionByHeading(page, '出库撤销单');
    const reversalRow = reversalSection
      .locator('tbody tr')
      .filter({ hasText: loaded.orderNo })
      .filter({ hasText: reason });
    await expect(reversalRow).toBeVisible({ timeout: 15000 });
    await expect(reversalRow).toContainText('待处置');
    await reversalRow.getByRole('button', { name: '重新入库', exact: true }).click();
    const resolveModal = modalWithTitle(page, '确认重新入库');
    await expect(resolveModal).toBeVisible();
    await resolveModal.getByLabel('处置备注（选填）', { exact: true })
      .fill('B89 O07 重新入库');
    await resolveModal.getByRole('button', { name: '确认重新入库', exact: true }).click();
    await expect(resolveModal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText('撤销单已重新入库。');
    await expect(reversalRow).toContainText('已重新入库');
    await expect(
      reversalRow.getByRole('button', { name: '重新入库', exact: true }),
    ).toHaveCount(0);

    const finalReversals = await api.reversalsForTask(loaded.taskId);
    expect(finalReversals).toHaveLength(1);
    expect(finalReversals[0].status).toBe('RESTOCKED');
    const ticketAfter = await api.getTicket(loaded.ticketId);
    expect(ticketAfter.status).toBe('IN_STOCK');
    expect(ticketAfter.on_hand_quantity).toBe(loaded.beforeTicket.on_hand_quantity);
    expect(ticketAfter.pallet_count).toBe(loaded.beforeTicket.pallet_count);
  } finally {
    await api.dispose();
  }
});

test('O08 撤销装车：LOADED 单据回到 OUTBOUND 且任务保持已出库', async ({ page }) => {
  const api = await createApi();
  try {
    const loaded = await createLoadedOrderFixture(api, 'O08');
    await loginAs(page, 'manager');
    await openOutbound(page);
    const detail = await openOrderDetail(page, loaded.orderNo);

    await detail.getByRole('button', { name: '撤销装车', exact: true }).click();
    const modal = modalWithTitle(page, '撤销装车');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '确认撤销装车', exact: true }).click();
    await expect(
      modal.getByText('请填写撤销原因 → 补全后再提交。', { exact: true }),
    ).toBeVisible();
    await modal.getByLabel('撤销原因', { exact: true }).fill('B89 O08 撤销装车');
    await modal.getByRole('button', { name: '确认撤销装车', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '装车已撤销，单据回到已出库。',
    );
    await expect(
      detail.locator('.shipyard-section-heading').getByText('已出库', { exact: true }),
    ).toBeVisible();

    const orderAfter = await api.getOrder(loaded.orderId);
    expect(orderAfter.order.status).toBe('OUTBOUND');
    expect(
      orderAfter.tasks.find((row) => row.task_id === loaded.taskId)?.status,
    ).toBe('OUTBOUND');
    expect(await api.reversalsForTask(loaded.taskId)).toHaveLength(0);
    await expect(
      detail.getByRole('button', { name: '撤销装车', exact: true }),
    ).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});

test('O09 退回入库：按票退回后票回 IN_STOCK，重复退回被拒', async ({ page }) => {
  const api = await createApi();
  try {
    const loaded = await createLoadedOrderFixture(api, 'O09');
    const reason = uniqueKey('O09-REASON');
    await loginAs(page, 'manager');
    await openOutbound(page);
    const detail = await openOrderDetail(page, loaded.orderNo);

    await detail.getByRole('button', { name: '退回入库', exact: true }).click();
    const modal = modalWithTitle(page, '退回入库');
    await expect(modal).toBeVisible();
    await modal.getByLabel('退回票货', { exact: true }).selectOption(loaded.ticketId);
    await modal.getByRole('button', { name: '确认退回', exact: true }).click();
    await expect(
      modal.getByText('请填写退回原因 → 补全后再提交。', { exact: true }),
    ).toBeVisible();
    await modal.getByLabel('退回原因', { exact: true }).fill(reason);
    await modal.getByRole('button', { name: '确认退回', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText('票货已退回入库。');

    const orderAfter = await api.getOrder(loaded.orderId);
    expect(
      orderAfter.tasks.find((row) => row.task_id === loaded.taskId)?.status,
    ).toBe('RETURNED');
    expect(
      orderAfter.returns.some(
        (row) => row.ticket_id === loaded.ticketId && row.reason === reason,
      ),
    ).toBe(true);
    const ticketAfter = await api.getTicket(loaded.ticketId);
    expect(ticketAfter.status).toBe('IN_STOCK');
    expect(ticketAfter.on_hand_quantity).toBe(loaded.beforeTicket.on_hand_quantity);

    await expect(
      detail.getByRole('heading', { name: '退回记录', exact: true }),
    ).toBeVisible();
    const returnRow = detail
      .locator('tbody tr')
      .filter({ hasText: loaded.ticketNo })
      .filter({ hasText: reason });
    await expect(returnRow).toBeVisible();

    await detail.getByRole('button', { name: '退回入库', exact: true }).click();
    const duplicateModal = modalWithTitle(page, '退回入库');
    await expect(duplicateModal).toBeVisible();
    await expect(
      duplicateModal.getByText('该单没有可退回的票货 → 刷新后查看单据状态。', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      duplicateModal.getByRole('button', { name: '确认退回', exact: true }),
    ).toBeDisabled();
    await expect(
      duplicateModal.getByLabel('退回票货', { exact: true }).locator('option'),
    ).toHaveCount(1);
    await duplicateModal.getByRole('button', { name: '取消', exact: true }).click();
    await expect(duplicateModal).toHaveCount(0);

    const duplicate = await api.rawPost(
      `/shipyard/outbound/orders/${loaded.orderId}/returns`,
      {
        ticket_id: loaded.ticketId,
        reason: 'B89 O09 重复退回应被拒绝',
        idempotency_key: uniqueKey('O09-DUP'),
      },
    );
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe('outbound_return_exists');
    const orderFinal = await api.getOrder(loaded.orderId);
    expect(
      orderFinal.returns.filter((row) => row.ticket_id === loaded.ticketId),
    ).toHaveLength(1);
  } finally {
    await api.dispose();
  }
});

let readOnlyFixture = null;

async function ensureReadOnlyFixture() {
  if (readOnlyFixture) return readOnlyFixture;
  const api = await createApi('manager');
  try {
    const uploaded = await ensureUploadedFixtureManifest(api);
    const loaded = await createLoadedOrderFixture(api, 'O10');
    const receivedBy = uniqueKey('O10-QA');
    const note = uniqueKey('O10-NOTE');
    await addHandover(api, loaded.orderId, { receivedBy, note });
    const orderDetail = await api.getOrder(loaded.orderId);
    expect(orderDetail.handovers.length).toBeGreaterThan(0);
    const photoTask = orderDetail.tasks.find((row) => row.task_id === loaded.taskId);
    expect(
      photoTask?.pallets.some((pallet) => pallet.photo_id),
    ).toBe(true);
    readOnlyFixture = {
      manifest: uploaded.manifest,
      loaded,
      receivedBy,
      note,
      photoTicketNo: photoTask.ticket_no
        || photoTask.task_no
        || photoTask.ticket_id
        || '—',
    };
    return readOnlyFixture;
  } finally {
    await api.dispose();
  }
}

for (const role of ['outbound', 'viewer']) {
  test(`O10 只读角色 ${role.toUpperCase()}：可下载原文件、查看照片与交接记录且无写入口`, async ({ page }) => {
    const fixture = await ensureReadOnlyFixture();
    await loginAs(page, role);
    await openOutbound(page);

    await expect(
      page.getByRole('button', { name: '手工出库单', exact: true }),
    ).toHaveCount(0);
    await expect(page.locator('.shipyard-dropzone')).toHaveCount(0);
    await expect(page.locator('#shipyard-formal-outbound-file')).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '识别并匹配库存', exact: true }),
    ).toHaveCount(0);

    const preview = await openManifestPreview(page, fixture.manifest.manifest_no);
    await expect(
      preview.getByRole('button', { name: CONFIRM_BUTTON, exact: true }),
    ).toHaveCount(0);
    await expect(
      preview.getByRole('button', { name: '生成变更单', exact: true }),
    ).toHaveCount(0);
    const downloadLink = preview.getByRole('link', {
      name: '下载原文件',
      exact: true,
    });
    await expect(downloadLink).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      downloadLink.click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.xlsx$/i);
    expect(await download.failure()).toBeNull();

    const detail = await openOrderDetail(page, fixture.loaded.orderNo);
    await expect(
      detail.getByRole('button', { name: '撤销装车', exact: true }),
    ).toHaveCount(0);
    await expect(
      detail.getByRole('button', { name: '退回入库', exact: true }),
    ).toHaveCount(0);
    const taskRow = detail.locator('tbody tr').filter({
      hasText: fixture.loaded.beforeTicket.material_code,
    });
    await expect(
      taskRow.getByRole('button', { name: '撤销出库', exact: true }),
    ).toHaveCount(0);

    const photoButton = taskRow.getByRole('button', { name: /^照片 \d+$/ });
    await expect(photoButton).toBeVisible();
    await photoButton.click();
    const photoModal = modalWithTitle(
      page,
      `票货照片 · ${fixture.photoTicketNo}`,
    );
    await expect(photoModal).toBeVisible();
    const photoImage = photoModal.locator('.shipyard-photo img').first();
    await expect(photoImage).toBeVisible();
    await expect
      .poll(async () => photoImage.evaluate((image) => image.naturalWidth))
      .toBeGreaterThan(0);
    await expect(photoModal.getByText('图片无法加载')).toHaveCount(0);
    await photoModal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(photoModal).toHaveCount(0);

    await expect(
      detail.getByText(new RegExp(`已签收：${fixture.receivedBy}`)),
    ).toBeVisible();
    const handoverRow = detail.locator('tbody tr').filter({
      hasText: fixture.note,
    });
    await expect(handoverRow).toBeVisible();
    await handoverRow.getByRole('button', { name: '查看', exact: true }).click();
    const handoverModal = modalWithTitle(page, `回单照片 · ${fixture.loaded.orderNo}`);
    await expect(handoverModal).toBeVisible();
    const handoverImage = handoverModal.locator('.shipyard-photo img').first();
    await expect(handoverImage).toBeVisible();
    await expect
      .poll(async () => handoverImage.evaluate((image) => image.naturalWidth))
      .toBeGreaterThan(0);
    await handoverModal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(handoverModal).toHaveCount(0);
  });
}

test('O10 VIEWER 查看出库照片应能加载图片', async ({ page }) => {
  const fixture = await ensureReadOnlyFixture();
  await loginAs(page, 'viewer');
  await openOutbound(page);
  const detail = await openOrderDetail(page, fixture.loaded.orderNo);
  const taskRow = detail.locator('tbody tr').filter({
    hasText: fixture.loaded.beforeTicket.material_code,
  });
  await taskRow.getByRole('button', { name: /^照片 \d+$/ }).click();
  const photoModal = modalWithTitle(
    page,
    `票货照片 · ${fixture.photoTicketNo}`,
  );
  await expect(photoModal).toBeVisible();
  const photoImage = photoModal.locator('.shipyard-photo img').first();
  await expect(photoImage).toBeVisible();
  await expect
    .poll(async () => photoImage.evaluate((image) => image.naturalWidth))
    .toBeGreaterThan(0);
});

test('F92 出库页默认显示清单 tab，提示不串到其他 tab', async ({ page }) => {
  await loginAs(page, 'manager');
  await openOutbound(page);

  await expect(page.getByRole('tab', { name: '出库清单', exact: true }))
    .toHaveAttribute('aria-selected', 'true');
  await expect(sectionByHeading(page, '导入正式出库清单')).toBeVisible();
  await expect(
    page.getByRole('heading', { name: '正式出库任务与装车', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: '出库撤销单', exact: true }),
  ).toHaveCount(0);

  await page.locator('#shipyard-formal-outbound-file').setInputFiles({
    name: 'bad.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not a workbook'),
  });
  const message = '只接受船厂下发的 .xlsx 正式出库清单 → 请重新导出后上传。';
  await expect(page.locator('.shipyard-notice')).toContainText(message);

  await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();
  await expect(page.locator('.shipyard-notice')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: '正式出库任务与装车', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: '导入正式出库清单', exact: true }),
  ).toHaveCount(0);

  await page.getByRole('tab', { name: '出库清单', exact: true }).click();
  await expect(page.locator('.shipyard-notice')).toContainText(message);
});

test('F98 出库详情浮窗排版：1440/1280、长订单、关闭与 404', async ({ page }) => {
  const api = await createApi();
  try {
    const loaded = await createLoadedOrderFixture(api, 'F98-LAYOUT');
    const receivedPrefix = uniqueKey('F98-QA');
    for (let index = 1; index <= 16; index += 1) {
      await addHandover(api, loaded.orderId, {
        receivedBy: `${receivedPrefix}-${index}`,
        note: uniqueKey(`F98-NOTE-${index}`),
      });
    }
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    await loginAs(page, 'manager');
    await openOutbound(page);
    const detailName = `正式出库单 · ${loaded.orderNo}`;
    const metrics = {};

    for (const viewport of [
      { width: 1440, height: 900, name: '1440x900' },
      { width: 1280, height: 800, name: '1280x800' },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const detail = await openOrderDetail(page, loaded.orderNo);
      await expect(detail.locator('.shipyard-order-detail')).toBeVisible();
      await expect(
        detail.getByRole('button', { name: '撤销装车', exact: true }),
      ).toBeVisible();
      await expect(
        detail.getByRole('button', { name: '退回入库', exact: true }),
      ).toBeVisible();
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `outbound-detail-${viewport.name}.png`),
      });
      metrics[viewport.name] = await page.evaluate(() => {
        const bounds = (node) => {
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
            right: Math.round(rect.right),
          };
        };
        const dialog = document.querySelector('[role="dialog"]');
        const body = dialog.querySelector('.modal-body');
        const table = body.querySelector('.shipyard-table-wrap');
        const content = document.querySelector('.content');
        return {
          viewport: { width: window.innerWidth, height: window.innerHeight },
          dialog: bounds(dialog),
          header: bounds(dialog.querySelector('.modal-header')),
          body: {
            ...bounds(body),
            clientHeight: body.clientHeight,
            scrollHeight: body.scrollHeight,
            overflowY: window.getComputedStyle(body).overflowY,
            scrollTop: body.scrollTop,
          },
          footer: bounds(dialog.querySelector('.modal-footer')),
          actions: bounds(body.querySelector('.shipyard-actions')),
          table: {
            ...bounds(table),
            clientWidth: table.clientWidth,
            scrollWidth: table.scrollWidth,
          },
          rows: body.querySelectorAll('tbody tr').length,
          contentScrollTop: content.scrollTop,
          document: {
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          },
        };
      });
      expect(metrics[viewport.name].dialog.x).toBeGreaterThanOrEqual(0);
      expect(metrics[viewport.name].dialog.y).toBeGreaterThanOrEqual(0);
      expect(metrics[viewport.name].dialog.right)
        .toBeLessThanOrEqual(viewport.width);
      expect(metrics[viewport.name].dialog.bottom)
        .toBeLessThanOrEqual(viewport.height);
      expect(metrics[viewport.name].body.scrollHeight)
        .toBeGreaterThan(metrics[viewport.name].body.clientHeight);
      expect(metrics[viewport.name].table.scrollWidth)
        .toBeLessThanOrEqual(metrics[viewport.name].table.clientWidth);
      expect(metrics[viewport.name].document.scrollWidth)
        .toBeLessThanOrEqual(metrics[viewport.name].document.clientWidth);

      await detail.locator('.modal-body').evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      await page.screenshot({
        path: path.join(
          EVIDENCE_DIR,
          `outbound-detail-long-scrolled-${viewport.name}.png`,
        ),
      });
      await expect(
        detail.locator('.modal-footer')
          .getByRole('button', { name: '关闭', exact: true }),
      ).toBeInViewport();
      await expect(
        detail.getByRole('button', { name: `关闭 ${detailName}`, exact: true }),
      ).toBeInViewport();
      metrics[viewport.name].bodyAtBottom = await detail
        .locator('.modal-body')
        .evaluate((node) => (
          node.scrollTop + node.clientHeight >= node.scrollHeight - 1
        ));
      expect(metrics[viewport.name].bodyAtBottom).toBe(true);

      await detail.locator('.modal-footer')
        .getByRole('button', { name: '关闭', exact: true }).click();
      await expect(detail).toHaveCount(0);
      await expect(page.locator('.shipyard-order-detail')).toHaveCount(0);
      if (viewport.width === 1440) {
        await page.screenshot({
          path: path.join(EVIDENCE_DIR, 'outbound-after-close-1440x900.png'),
        });
      }
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route(
      /\/api\/shipyard\/outbound\/orders\/[^/?]+$/,
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === `/api/shipyard/outbound/orders/${loaded.orderId}`) {
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'outbound_order_not_found' }),
          });
          return;
        }
        await route.continue();
      },
    );
    const orderRow = sectionByHeading(page, '正式出库任务与装车')
      .locator('tbody tr')
      .filter({ hasText: loaded.orderNo });
    await expect(orderRow).toBeVisible({ timeout: 15000 });
    await orderRow.getByRole('button', { name: '查看任务', exact: true }).click();
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '该出库单已不存在，列表已刷新 → 请从订单表重新选择。',
      }),
    ).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('dialog', {
      name: detailName,
      exact: true,
    })).toHaveCount(0);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, 'outbound-detail-404-1440x900.png'),
    });
    metrics['404'] = {
      dialogCount: await page.getByRole('dialog', { name: detailName }).count(),
      noticeVisible: true,
    };
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '98-layout-metrics.json'),
      `${JSON.stringify(metrics, null, 2)}\n`,
    );
  } finally {
    await api.dispose();
  }
});

test('F98 订单详情在宽浮窗中，关闭按钮/遮罩/ESC 关闭后不残留', async ({ page }) => {
  const api = await createApi();
  try {
    const emptyOrder = await createShortageOrder(api);
    const orderNo = emptyOrder.order.outbound_order_no;
    await loginAs(page, 'manager');
    await openOutbound(page);
    await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();
    const orderRow = sectionByHeading(page, '正式出库任务与装车')
      .locator('tbody tr')
      .filter({ hasText: orderNo });
    await expect(orderRow).toBeVisible({ timeout: 20000 });
    await orderRow.scrollIntoViewIfNeeded();
    const scrollBefore = await page.locator('.content').evaluate((node) => node.scrollTop);
    const detailName = `正式出库单 · ${orderNo}`;

    await orderRow.getByRole('button', { name: '查看任务', exact: true }).click();
    let dialog = page.getByRole('dialog', { name: detailName, exact: true });
    await expect(dialog).toBeVisible({ timeout: 15000 });
    await expect(dialog).toHaveClass(/modal-wide/);
    await expect(dialog.locator('.shipyard-order-detail')).toBeVisible();
    expect(await page.locator('.content').evaluate((node) => node.scrollTop))
      .toBe(scrollBefore);
    const viewport = await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
    }));
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);

    await dialog.locator('.modal-footer')
      .getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.shipyard-order-detail')).toHaveCount(0);

    await orderRow.getByRole('button', { name: '查看任务', exact: true }).click();
    dialog = page.getByRole('dialog', { name: detailName, exact: true });
    await expect(dialog).toBeVisible({ timeout: 15000 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.shipyard-order-detail')).toHaveCount(0);

    await orderRow.getByRole('button', { name: '查看任务', exact: true }).click();
    dialog = page.getByRole('dialog', { name: detailName, exact: true });
    await expect(dialog).toBeVisible({ timeout: 15000 });
    await page.locator('.modal-overlay').last().click({ position: { x: 5, y: 5 } });
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.shipyard-order-detail')).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});

test('F92 查看任务 404：刷新订单列表、清空详情并就近提示', async ({ page }) => {
  const api = await createApi();
  try {
    const loaded = await createLoadedOrderFixture(api, 'F92-404');
    await loginAs(page, 'manager');
    await openOutbound(page);

    let hideOrder = false;
    await page.route(
      /\/api\/shipyard\/outbound\/orders\/[^/?]+$/,
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === `/api/shipyard/outbound/orders/${loaded.orderId}`) {
          hideOrder = true;
          await route.fulfill({
            status: 404,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'outbound_order_not_found' }),
          });
          return;
        }
        await route.continue();
      },
    );
    await page.route(/\/api\/shipyard\/outbound\/orders\?/, async (route) => {
      if (!hideOrder) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const body = await response.json();
      body.orders = (body.orders || []).filter(
        (order) => order.outbound_order_id !== loaded.orderId,
      );
      await route.fulfill({ response, json: body });
    });

    await page.getByRole('tab', { name: '出库单与任务', exact: true }).click();
    const ordersSection = sectionByHeading(page, '正式出库任务与装车');
    const orderRow = ordersSection.locator('tbody tr').filter({
      hasText: loaded.orderNo,
    });
    await expect(orderRow).toBeVisible({ timeout: 15000 });
    await orderRow.getByRole('button', { name: '查看任务', exact: true }).click();

    const notice = page.locator('.shipyard-notice').filter({
      hasText: '该出库单已不存在，列表已刷新 → 请从订单表重新选择。',
    });
    await expect(notice).toBeVisible({ timeout: 15000 });
    await expect(orderRow).toHaveCount(0);
    await expect(
      page.getByRole('heading', {
        name: `正式出库单 · ${loaded.orderNo}`,
        exact: true,
      }),
    ).toHaveCount(0);
    const noticeBox = await notice.boundingBox();
    expect(noticeBox).not.toBeNull();
    expect(noticeBox.y + noticeBox.height).toBeLessThan(1000);
  } finally {
    await api.dispose();
  }
});

test('F98 关闭后重新打开同一张出库单仍请求最新详情并聚焦浮窗', async ({ page }) => {
  const api = await createApi();
  try {
    const emptyOrder = await createShortageOrder(api);
    const orderNo = emptyOrder.order.outbound_order_no;
    const orderId = emptyOrder.order.outbound_order_id;
    await loginAs(page, 'manager');
    await openOutbound(page);

    const detailRequests = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === `/api/shipyard/outbound/orders/${orderId}`) {
        detailRequests.push(request);
      }
    });

    const detail = await openOrderDetail(page, orderNo);
    await expect(detail).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.textContent || ''))
      .toContain(orderNo);
    const firstCount = detailRequests.length;
    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);

    const orderRow = sectionByHeading(page, '正式出库任务与装车')
      .locator('tbody tr')
      .filter({ hasText: orderNo });
    await orderRow.getByRole('button', { name: '查看任务', exact: true }).click();
    await expect.poll(() => detailRequests.length).toBe(firstCount + 1);
    const reopened = page.getByRole('dialog', {
      name: `正式出库单 · ${orderNo}`,
      exact: true,
    });
    await expect(reopened).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.textContent || ''))
      .toContain(orderNo);
  } finally {
    await api.dispose();
  }
});

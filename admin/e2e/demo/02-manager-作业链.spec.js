import { test, expect } from '@playwright/test';
import { createApi } from '../api.js';
import {
  createConfirmableManifest,
  createLoadedOrderFixture,
  createManualManifest,
  firstActiveBinding,
} from '../outbound-helpers.js';
import {
  ensureShipConfigured,
  uniqueTag,
} from '../inbound-helpers.js';
import {
  createZoneWithBins,
  listInventoryTickets,
} from '../inventory-helpers.js';
import {
  beat,
  capture,
  loginUi,
  saveVideo,
} from './demo-helpers.js';
import {
  gotoAudit,
  gotoInventory,
  gotoOutbound,
  inboundUploadConfirm,
  inventoryCreateCount,
  inventoryMove,
  outboundChange,
  outboundConfirm,
  outboundUnload,
  resetInventoryFilters,
  ticketRow,
  walkReports,
} from './demo-flows.js';

test.afterEach(async ({ page }, testInfo) => {
  await saveVideo(page, testInfo);
});

let setup;

test.beforeAll(async () => {
  const tag = uniqueTag('demo02');
  const api = await createApi('manager');
  const adminApi = await createApi('admin');
  try {
    await ensureShipConfigured(api, {
      shipNo: 'H9909',
      engineeringNo: 'H9909',
      productionDrawingNo: 'D-001',
    });
    const confirmable = await createConfirmableManifest(api, 'DEMO02');
    const loaded = await createLoadedOrderFixture(api, 'DEMO02-UNLOAD');
    const binding = await firstActiveBinding(api);
    const parentPayload = await createManualManifest(api, {
      factoryShipmentNo: `DEMO02-CHANGE-${tag}`.toUpperCase(),
      lines: [{
        ship_no: binding.ship_no,
        engineering_no: binding.engineering_no || null,
        production_drawing_no: binding.production_drawing_no || 'D-001',
        manufacturer_name: binding.manufacturer_name || null,
        material_code: `MAT-${tag}-NONE`.toUpperCase(),
        item_name: '演示缺口物料',
        item_spec: `SPEC-${tag}`.toUpperCase(),
        demand_quantity: '1',
        unit: '件',
        expected_pallet_count: 1,
      }],
    });
    const countZone = await createZoneWithBins(adminApi, 'DEMOCOUNT', 2);
    const excluded = new Set([
      confirmable.ticket.ticket_id,
      loaded.ticketId,
    ]);
    const inStock = (await listInventoryTickets(api, { status: 'IN_STOCK' }))
      .items || [];
    const countTicket = inStock.find(
      (row) => !excluded.has(row.ticket_id)
        && Number(row.on_hand_quantity) > 0,
    );
    if (!countTicket) throw new Error('演示 02 缺少盘点用 IN_STOCK 票货');
    setup = {
      tag,
      confirmable,
      loaded,
      parent: parentPayload.manifest,
      countZone,
      countTicketNo: countTicket.ticket_no,
      expectedCount: String(Number(countTicket.on_hand_quantity)),
    };
  } finally {
    await adminApi.dispose();
    await api.dispose();
  }
});

test('02-manager-作业链', async ({ page }) => {
  await loginUi(page, 'manager');
  // F123: supervisors now land on the shipyard inventory board.
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await expect(page.getByRole('link', { name: '基础数据', exact: true }))
    .toHaveCount(0);
  await expect(page.getByRole('link', { name: '用户', exact: true }))
    .toHaveCount(0);
  await beat(page, 600);
  await capture(page, 'b89-demo-02-login.png');

  await inboundUploadConfirm(page, `${setup.tag}-in`);
  await beat(page, 500);

  await gotoInventory(page);
  const filter = page.locator('.filter-bar');
  await page.getByLabel('搜索票货').fill(setup.countTicketNo);
  await filter.getByLabel('状态', { exact: true }).selectOption('IN_STOCK');
  await expect(ticketRow(page, setup.countTicketNo)).toBeVisible({
    timeout: 15_000,
  });
  await beat(page, 500);
  await capture(page, 'b89-demo-02-inventory-filter.png');
  await resetInventoryFilters(page);

  await inventoryMove(
    page,
    setup.countTicketNo,
    setup.countZone.bins[0].bin_id,
    '演示 02：改派到盘点库位',
  );
  await inventoryCreateCount(
    page,
    setup.countZone.zone.zone_id,
    setup.countZone.zoneLabel,
    `演示 02 盘点 ${setup.tag}`,
    setup.expectedCount,
  );

  await gotoOutbound(page);
  await outboundConfirm(page, setup.confirmable.manifestNo);
  await beat(page, 500);
  await capture(page, 'b89-demo-02-order-detail.png');
  await outboundChange(
    page,
    setup.parent.manifest_no,
    `演示 02 变更 ${setup.tag}`,
  );
  await outboundUnload(
    page,
    setup.loaded.orderNo,
    '演示 02：撤销装车',
  );
  await beat(page, 400);

  await walkReports(page);
  await beat(page, 400);
  await capture(page, 'b89-demo-02-reports.png');
  await gotoAudit(page);
  await capture(page, 'b89-demo-02-audit.png');
  await beat(page, 500);
});

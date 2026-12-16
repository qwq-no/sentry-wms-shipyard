import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { loginAs } from './fixtures.js';

// B89: shared fixtures and page helpers for the inventory action spec. All
// setup/read-back still goes through the public HTTP API (api.js); the UI is
// only driven for the operation under test.
export const WAREHOUSE_ID = 1;
export const VIEWPORT = { width: 1440, height: 900 };

export function uniqueSuffix(prefix = 'B89') {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

export function requireOk(result, label) {
  if (!result?.ok) {
    throw new Error(
      `${label}: HTTP ${result?.status} ${String(result?.text || '').slice(0, 400)}`,
    );
  }
  return result.body;
}

export async function createZoneWithBins(api, prefix, binCount = 1) {
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  // zones.zone_code is varchar(20) in the admin warehouse API.
  const zoneCode = `${prefix}-${suffix}`.slice(0, 20);
  const zoneName = `${prefix} 区域 ${suffix}`;
  const zone = requireOk(
    await api.rawPost('/admin/zones', {
      warehouse_id: WAREHOUSE_ID,
      zone_code: zoneCode,
      zone_name: zoneName,
      zone_type: 'STORAGE',
    }),
    '创建 E2E 区域',
  );
  const bins = [];
  for (let index = 1; index <= binCount; index += 1) {
    const binCode = `${zoneCode}-${index}`.slice(0, 64);
    const bin = requireOk(
      await api.rawPost('/admin/bins', {
        zone_id: zone.zone_id,
        warehouse_id: WAREHOUSE_ID,
        bin_code: binCode,
        bin_barcode: binCode,
        bin_type: 'Staging',
      }),
      '创建 E2E 库位',
    );
    bins.push(bin);
  }
  return { zone, bins, zoneLabel: `${zoneCode} / ${zoneName}` };
}

export async function listInventoryTickets(api, params = {}) {
  const query = new URLSearchParams({
    warehouse_id: String(WAREHOUSE_ID),
    limit: '200',
    offset: '0',
    ...params,
  });
  return requireOk(
    await api.rawGet(`/shipyard/inventory/tickets?${query.toString()}`),
    '读取库存票货',
  );
}

export async function pickTicket(api, predicate, label) {
  const data = await listInventoryTickets(api);
  const ticket = (data.items || []).find(predicate);
  if (!ticket) throw new Error(`没有可用的票货夹具：${label}`);
  return ticket;
}

export async function moveTicketViaApi(api, ticketId, binId, reason, temporary) {
  const body = { bin_id: binId, reason };
  if (temporary !== undefined) body.temporary = temporary;
  return requireOk(
    await api.rawJson('POST', `/shipyard/inventory/tickets/${ticketId}/move`, body),
    'API 改派票货',
  );
}

export async function getTicketMoves(api, ticketId) {
  const data = requireOk(
    await api.rawGet(
      `/shipyard/inventory/tickets/${ticketId}/moves?warehouse_id=${WAREHOUSE_ID}`,
    ),
    '读取改派记录',
  );
  return data.moves || [];
}

export async function getCountDetail(api, countId) {
  return requireOk(
    await api.rawGet(
      `/shipyard/inventory/counts/${countId}?warehouse_id=${WAREHOUSE_ID}`,
    ),
    '读取盘点单',
  );
}

export async function findCountByNote(api, note) {
  const data = requireOk(
    await api.rawGet(
      `/shipyard/inventory/counts?warehouse_id=${WAREHOUSE_ID}&limit=200&offset=0`,
    ),
    '读取盘点单列表',
  );
  return (data.items || []).find((row) => row.note === note) || null;
}

export async function createCountViaApi(api, {
  zoneId,
  note,
  fill,
  submit = false,
}) {
  const created = requireOk(
    await api.rawPost('/shipyard/inventory/counts', {
      warehouse_id: WAREHOUSE_ID,
      zone_id: zoneId,
      note,
    }),
    '创建盘点单夹具',
  );
  const countId = created.session?.count_id;
  if (!countId) throw new Error('创建盘点单夹具没有返回 count_id');
  if (fill) {
    const lines = (created.lines || []).map((line) => ({
      line_id: line.line_id,
      counted_quantity: fill(line),
    }));
    requireOk(
      await api.rawJson(
        'PUT',
        `/shipyard/inventory/counts/${countId}/lines?warehouse_id=${WAREHOUSE_ID}`,
        { lines },
      ),
      '录入盘点夹具实盘数',
    );
  }
  if (submit) {
    requireOk(
      await api.rawJson(
        'POST',
        `/shipyard/inventory/counts/${countId}/submit?warehouse_id=${WAREHOUSE_ID}`,
        {},
      ),
      '提交盘点夹具复核',
    );
  }
  return {
    countId,
    created,
    detail: await getCountDetail(api, countId),
  };
}

export async function openInventory(page, role = 'admin') {
  await loginAs(page, role);
  await page.getByRole('link', { name: '船厂库存看板', exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await expect(
    page.getByRole('heading', { name: '船厂库存看板', exact: true }),
  ).toBeVisible();
}

export function ticketRow(page, ticketNo) {
  return page
    .locator('section.shipyard-ticket-list tbody tr')
    .filter({ hasText: ticketNo })
    .first();
}

export function countSection(page) {
  return page
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: '盘点', exact: true }) })
    .first();
}

export function countRow(page, zoneCode) {
  return countSection(page).locator('tbody tr').filter({ hasText: zoneCode }).first();
}

export function modalWithHeading(page, name) {
  return page.locator('.modal').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
}

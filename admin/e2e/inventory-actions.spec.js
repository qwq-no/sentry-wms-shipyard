import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import { formatQuantity } from '../src/utils/shipyardDisplay.js';
import {
  WAREHOUSE_ID,
  VIEWPORT,
  uniqueSuffix,
  requireOk,
  createZoneWithBins,
  listInventoryTickets,
  pickTicket,
  moveTicketViaApi,
  getTicketMoves,
  getCountDetail,
  findCountByNote,
  createCountViaApi,
  openInventory,
  ticketRow,
  countRow,
  modalWithHeading,
} from './inventory-helpers.js';

test.beforeEach(async ({ page }) => {
  await page.setViewportSize(VIEWPORT);
});

// B89: batch 89 "B 库存看板" (I01-I05, I08-I11). I06/I07 and the basic split
// happy path are covered by inventory-quarantine.spec.js and
// business-chains.spec.js. Every fixture is built through the public HTTP API
// with a unique suffix; the dev database is restored by run.ps1 after the run.
test('I01 看板汇总与票货列表数字与接口一致', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const summary = requireOk(
      await api.rawGet(`/shipyard/inventory/summary?warehouse_id=${WAREHOUSE_ID}`),
      '读取库存汇总',
    );
    const list = requireOk(
      await api.rawGet(
        `/shipyard/inventory/tickets?warehouse_id=${WAREHOUSE_ID}&limit=50&offset=0`,
      ),
      '读取票货列表',
    );

    await openInventory(page);
    const board = page.locator('section.shipyard-zone-board');
    await expect(
      board.getByRole('heading', { name: '区域概览', exact: true }),
    ).toBeVisible();
    await expect(board.locator('tbody tr')).toHaveCount(summary.zones.length);
    const boardRows = await board.locator('tbody tr').evaluateAll((rows) => (
      rows.map((row) => Array.from(row.querySelectorAll('td')).map(
        (cell) => (cell.textContent || '').trim(),
      ))
    ));
    expect(boardRows).toEqual(summary.zones.map((zone) => [
      `${zone.zone_code} / ${zone.zone_name}`,
      String(zone.ticket_count),
      String(zone.pallet_count),
      formatQuantity(zone.on_hand_quantity),
      formatQuantity(zone.pending_quantity),
      String(zone.shortage_ticket_count),
      zone.ship_nos.length > 0 ? zone.ship_nos.join(', ') : '—',
    ]));
    const totalCells = await board.locator('tfoot tr td').allTextContents();
    expect(totalCells.map((cell) => cell.trim())).toEqual([
      String(summary.totals.ticket_count),
      String(summary.totals.pallet_count),
      formatQuantity(summary.totals.on_hand_quantity),
      formatQuantity(summary.totals.pending_quantity),
      String(summary.totals.shortage_ticket_count),
      summary.totals.ship_nos.length > 0 ? summary.totals.ship_nos.join(', ') : '—',
    ]);

    const listSection = page.locator('section.shipyard-ticket-list');
    await expect(
      listSection.getByRole('heading', { name: '票货列表', exact: true }),
    ).toBeVisible();
    await expect(listSection.locator('tbody tr')).toHaveCount(list.items.length);
    for (const item of list.items) {
      await expect(
        listSection.locator('tbody tr').filter({ hasText: item.ticket_no }).first(),
      ).toBeVisible();
    }
    const sample = list.items.find((item) => item.ticket_no);
    if (sample) {
      const sampleRow = listSection.locator('tbody tr')
        .filter({ hasText: sample.ticket_no })
        .first();
      const statusLabels = {
        EXPECTED: '待到货',
        PARTIAL: '部分到货',
        IN_STOCK: '在库',
        ALLOCATED: '已分配',
        OUTBOUND: '已出库',
        CANCELLED: '已取消',
        EXCEPTION: '待处置',
        QUARANTINED: '隔离待检',
      };
      const statusLabel = statusLabels[sample.status] || sample.status;
      await expect(sampleRow.getByText(statusLabel, { exact: true }))
        .toHaveAttribute('title', sample.status);
      await expect(sampleRow).toContainText(formatQuantity(sample.on_hand_quantity));
    }
    const pages = Math.max(1, Math.ceil(list.total / 50));
    await expect(listSection.locator('.pagination')).toContainText(
      `第 1 / ${pages} 页（共 ${list.total} 条）`,
    );
  } finally {
    await api.dispose();
  }
});

test('I02 库存筛选关键词船号状态区域临时存放与清空切换仓库恢复', async ({
  page,
}) => {
  const api = await createApi('admin');
  try {
    const fixture = await createZoneWithBins(api, 'B89I02');
    const ticket = await pickTicket(
      api,
      (row) => row.status === 'IN_STOCK' && Number(row.on_hand_quantity) > 0,
      'I02 临时票货',
    );
    await moveTicketViaApi(
      api,
      ticket.ticket_id,
      fixture.bins[0].bin_id,
      `B89 I02 临时存放 ${uniqueSuffix()}`,
      true,
    );
    const moved = await api.getTicket(ticket.ticket_id);
    expect(moved.temporary_since).toBeTruthy();

    const listSection = page.locator('section.shipyard-ticket-list');
    const filterBar = page.locator('.filter-bar');
    const search = filterBar.getByLabel('搜索票货');
    const shipInput = filterBar.getByLabel('船号', { exact: true });
    const statusSelect = filterBar.getByLabel('状态', { exact: true });
    const zoneSelect = filterBar.getByLabel('区域', { exact: true });
    const tempCheckbox = filterBar.getByLabel('只看临时存放', { exact: true });
    const pagination = listSection.locator('.pagination');

    async function expectTotal(params) {
      const query = new URLSearchParams({
        warehouse_id: String(WAREHOUSE_ID),
        limit: '50',
        offset: '0',
        ...params,
      });
      const data = requireOk(
        await api.rawGet(`/shipyard/inventory/tickets?${query.toString()}`),
        '读取筛选结果',
      );
      await expect(pagination).toContainText(`共 ${data.total} 条`);
      return data;
    }

    async function resetFilters() {
      await search.fill('');
      await shipInput.fill('');
      await statusSelect.selectOption('');
      await zoneSelect.selectOption('');
      if (await tempCheckbox.isChecked()) await tempCheckbox.uncheck();
      await expect(search).toHaveValue('');
      await expect(shipInput).toHaveValue('');
      await expect(statusSelect).toHaveValue('');
      await expect(zoneSelect).toHaveValue('');
      await expect(tempCheckbox).not.toBeChecked();
    }

    await openInventory(page, 'admin');
    const base = await expectTotal({});
    expect(base.total).toBeGreaterThanOrEqual(1);

    await search.fill(ticket.ticket_no);
    await expectTotal({ q: ticket.ticket_no });
    await expect(ticketRow(page, ticket.ticket_no)).toBeVisible({ timeout: 15000 });

    await search.fill('');
    await shipInput.fill(ticket.ship_no);
    await expectTotal({ ship_no: ticket.ship_no });
    await expect(ticketRow(page, ticket.ticket_no)).toBeVisible({ timeout: 15000 });

    await shipInput.fill('');
    await statusSelect.selectOption('IN_STOCK');
    await expectTotal({ status: 'IN_STOCK' });
    await expect(ticketRow(page, ticket.ticket_no)).toBeVisible({ timeout: 15000 });

    await statusSelect.selectOption('');
    await zoneSelect.selectOption(String(fixture.zone.zone_id));
    const zoneData = await expectTotal({ zone_id: fixture.zone.zone_id });
    expect(zoneData.total).toBe(1);
    await expect(ticketRow(page, ticket.ticket_no)).toBeVisible({ timeout: 15000 });

    await zoneSelect.selectOption('');
    await tempCheckbox.check();
    const tempData = await expectTotal({ temporary: 'true' });
    expect(tempData.items.some((row) => row.ticket_id === ticket.ticket_id)).toBe(true);
    await expect(ticketRow(page, ticket.ticket_no)).toBeVisible({ timeout: 15000 });

    await resetFilters();
    await expectTotal({});
    await expect(ticketRow(page, ticket.ticket_no)).toBeVisible({ timeout: 15000 });

    const warehouses = requireOk(
      await api.rawGet('/warehouses/list'),
      '读取仓库列表',
    ).warehouses || [];
    const activePicker = page.locator('span.topbar-wh-picker');
    const activeCode = ((await activePicker.textContent()) || '')
      .replace('/', '')
      .trim();
    const current = warehouses.find((row) => row.code === activeCode);
    expect(current, `无法在仓库列表找到当前仓库 ${activeCode}`).toBeTruthy();
    const other = warehouses.find((row) => row.id !== current.id);

    await search.fill(ticket.ticket_no);
    await tempCheckbox.check();
    await activePicker.click();
    const options = page.locator('.topbar-wh-dropdown .topbar-wh-option');
    if (other) {
      await expect(options.filter({ hasText: other.code }).first()).toBeVisible();
      await options.filter({ hasText: other.code }).first().click();
      await expect(page.locator('span.topbar-wh-picker')).toContainText(other.code);
      await expect(search).toHaveValue('');
      await expect(shipInput).toHaveValue('');
      await expect(statusSelect).toHaveValue('');
      await expect(zoneSelect).toHaveValue('');
      // F92: the temporary-only filter is reset together with the other
      // filters; the dedicated I02 case below asserts that behaviour.

      const otherSummary = requireOk(
        await api.rawGet(`/shipyard/inventory/summary?warehouse_id=${other.id}`),
        '读取切换后汇总',
      );
      if (otherSummary.zones.length === 0) {
        await expect(page.locator('section.shipyard-zone-board')).toContainText(
          '暂无区域库存数据',
        );
      } else {
        await expect(
          page.locator('section.shipyard-zone-board tbody tr'),
        ).toHaveCount(otherSummary.zones.length);
      }

      await page.locator('span.topbar-wh-picker').click();
      await expect(options.filter({ hasText: current.code }).first()).toBeVisible();
      await options.filter({ hasText: current.code }).first().click();
      await expect(page.locator('span.topbar-wh-picker')).toContainText(current.code);
    } else {
      await expect(options.filter({ hasText: current.code }).first()).toHaveClass(
        /active/,
      );
      await activePicker.click();
      await resetFilters();
    }
  } finally {
    await api.dispose();
  }
});

test('I02 切换仓库后只看临时存放筛选应恢复未勾选', async ({ page }) => {
  const api = await createApi('admin');
  try {
    await openInventory(page, 'admin');
    const activePicker = page.locator('span.topbar-wh-picker');
    const warehouses = requireOk(
      await api.rawGet('/warehouses/list'),
      '读取仓库列表',
    ).warehouses || [];
    const code = ((await activePicker.textContent()) || '').replace('/', '').trim();
    const current = warehouses.find((row) => row.code === code) || warehouses[0];
    const other = warehouses.find((row) => row.id !== current?.id);
    test.skip(!current || !other, '需要两个可用仓库才能验证切换复位');
    const tempCheckbox = page
      .locator('.filter-bar')
      .getByLabel('只看临时存放', { exact: true });
    await tempCheckbox.check();
    await expect(tempCheckbox).toBeChecked();
    await activePicker.click();
    await page
      .locator('.topbar-wh-dropdown .topbar-wh-option')
      .filter({ hasText: other.code })
      .first()
      .click();
    await expect(page.locator('span.topbar-wh-picker')).toContainText(other.code);
    await expect(tempCheckbox).not.toBeChecked();
  } finally {
    await api.dispose();
  }
});

test('I03 拆票负向校验：原因必填、整票拆空被拒绝且不改票货', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const ticket = await pickTicket(
      api,
      (row) => row.status === 'IN_STOCK' && row.pallet_count >= 2,
      'I03 两托票货',
    );
    const before = await api.getTicket(ticket.ticket_id);
    expect(before.pallets.length).toBeGreaterThanOrEqual(2);
    const listBefore = requireOk(
      await api.rawGet(
        `/shipyard/inventory/tickets?warehouse_id=${WAREHOUSE_ID}&limit=1&offset=0`,
      ),
      '读取票货总数',
    );
    const splitRequests = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const { pathname } = new URL(request.url());
      if (/\/api\/shipyard\/inbound\/tickets\/[^/]+\/split$/.test(pathname)) {
        splitRequests.push(pathname);
      }
    });

    await openInventory(page, 'admin');
    await page.getByLabel('搜索票货').fill(before.ticket_no);
    const row = ticketRow(page, before.ticket_no);
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.click();
    const detailModal = modalWithHeading(page, `票货 ${before.ticket_no}`);
    await expect(detailModal).toBeVisible();
    await detailModal.getByRole('button', { name: '拆票', exact: true }).click();
    const splitModal = modalWithHeading(page, `拆票 ${before.ticket_no}`);
    await expect(splitModal).toBeVisible();
    const submit = splitModal.getByRole('button', { name: '确认拆票', exact: true });

    await submit.click();
    await expect(splitModal.getByRole('alert')).toContainText(
      '至少选择一托 → 勾选要拆出去的托。',
    );

    for (const pallet of before.pallets) {
      await splitModal
        .getByLabel(`选择托 ${pallet.tag_suffix}`, { exact: true })
        .check();
    }
    await splitModal.getByLabel('拆票原因').fill(`B89 I03 拆空 ${uniqueSuffix()}`);
    await submit.click();
    await expect(splitModal.getByRole('alert')).toContainText(
      '不能把整票拆空 → 至少留一托。',
    );

    const lastPallet = before.pallets[before.pallets.length - 1];
    await splitModal
      .getByLabel(`选择托 ${lastPallet.tag_suffix}`, { exact: true })
      .uncheck();
    await splitModal.getByLabel('拆票原因').fill('');
    await submit.click();
    await expect(splitModal.getByRole('alert')).toContainText(
      '请填写拆票原因 → 补全后再提交。',
    );

    expect(splitRequests).toEqual([]);
    await expect(splitModal).toBeVisible();
    const after = await api.getTicket(before.ticket_id);
    expect(after.status).toBe(before.status);
    expect(after.pallet_count).toBe(before.pallet_count);
    expect(after.tag_suffixes).toEqual(before.tag_suffixes);
    const listAfter = requireOk(
      await api.rawGet(
        `/shipyard/inventory/tickets?warehouse_id=${WAREHOUSE_ID}&limit=1&offset=0`,
      ),
      '读取票货总数',
    );
    expect(listAfter.total).toBe(listBefore.total);
  } finally {
    await api.dispose();
  }
});

test('I04 改派：目标库位与原因必填，成功后库位和改派记录更新', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const ticket = await pickTicket(
      api,
      (row) => row.status === 'IN_STOCK' && row.bin_id !== null,
      'I04 改派票货',
    );
    const bins = requireOk(
      await api.rawGet(`/shipyard/inventory/bins?warehouse_id=${WAREHOUSE_ID}`),
      '读取库位',
    ).bins;
    const candidates = bins.filter(
      (bin) => bin.is_active !== false
        && bin.bin_id !== ticket.bin_id
        && bin.zone_type !== 'QUARANTINE',
    );
    const target = candidates.find((bin) => (bin.mapped_ship_nos || []).length === 0)
      || candidates[0];
    expect(target).toBeTruthy();
    const movesBefore = await getTicketMoves(api, ticket.ticket_id);
    const reason = `B89 I04 改派 ${uniqueSuffix()}`;

    await openInventory(page, 'admin');
    await page.getByLabel('搜索票货').fill(ticket.ticket_no);
    const row = ticketRow(page, ticket.ticket_no);
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.click();
    const detailModal = modalWithHeading(page, `票货 ${ticket.ticket_no}`);
    await expect(detailModal).toBeVisible();
    await detailModal.getByRole('button', { name: '改派区域', exact: true }).click();
    const moveModal = modalWithHeading(page, `改派票货 ${ticket.ticket_no}`);
    await expect(moveModal).toBeVisible();
    const binSelect = moveModal.getByLabel('目标库位');
    await expect
      .poll(async () => binSelect.locator('option').count(), { timeout: 10000 })
      .toBeGreaterThan(1);
    const submit = moveModal.getByRole('button', { name: '确认改派', exact: true });

    await submit.click();
    await expect(moveModal.getByRole('alert')).toContainText(
      '请填写改派原因 → 补全后再提交。',
    );
    await moveModal.getByLabel('改派原因').fill(reason);
    await submit.click();
    await expect(moveModal.getByRole('alert')).toContainText(
      '请选择目标库位 → 从下拉列表中选一个。',
    );
    await binSelect.selectOption(String(target.bin_id));
    await submit.click();

    await expect(detailModal.getByText('改派成功', { exact: true })).toBeVisible();
    await expect(moveModal).toHaveCount(0);
    await expect(detailModal).toContainText(reason);
    await expect(detailModal).toContainText(target.location_path);

    await expect
      .poll(async () => (await api.getTicket(ticket.ticket_id)).bin_id)
      .toBe(target.bin_id);
    const after = await api.getTicket(ticket.ticket_id);
    expect(after.bin_code).toBe(target.bin_code);
    expect(after.location_path).toBe(target.location_path);
    const movesAfter = await getTicketMoves(api, ticket.ticket_id);
    expect(movesAfter).toHaveLength(movesBefore.length + 1);
    expect(movesAfter[0]).toMatchObject({
      ticket_id: ticket.ticket_id,
      from_bin_id: ticket.bin_id,
      to_bin_id: target.bin_id,
      reason,
    });
  } finally {
    await api.dispose();
  }
});

test('I05 批量改派：清空选择后同船多选成功', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const inStock = await listInventoryTickets(api, {
      status: 'IN_STOCK',
      limit: '50',
    });
    const byShip = new Map();
    for (const row of inStock.items || []) {
      if (!byShip.has(row.ship_no)) byShip.set(row.ship_no, []);
      byShip.get(row.ship_no).push(row);
    }
    const pair = Array.from(byShip.values()).find((rows) => rows.length >= 2);
    expect(pair, '需要同船两张 IN_STOCK 票货').toBeTruthy();
    const [first, second] = pair;
    const bins = requireOk(
      await api.rawGet(`/shipyard/inventory/bins?warehouse_id=${WAREHOUSE_ID}`),
      '读取库位',
    ).bins;
    const currentBins = new Set([first.bin_id, second.bin_id]);
    const target = bins.find(
      (bin) => bin.is_active !== false
        && !currentBins.has(bin.bin_id)
        && bin.zone_type !== 'QUARANTINE'
        && (bin.mapped_ship_nos || []).length === 0,
    ) || bins.find(
      (bin) => bin.is_active !== false
        && !currentBins.has(bin.bin_id)
        && bin.zone_type !== 'QUARANTINE',
    );
    expect(target).toBeTruthy();
    const reason = `B89 I05 同船批量 ${uniqueSuffix()}`;

    await openInventory(page, 'admin');
    const selectFirst = page.getByLabel(`选择票货 ${first.ticket_no}`, {
      exact: true,
    });
    const selectSecond = page.getByLabel(`选择票货 ${second.ticket_no}`, {
      exact: true,
    });
    const batchButton = page.getByRole('button', {
      name: '批量改派库位',
      exact: true,
    });
    await expect(batchButton).toBeDisabled();
    await selectFirst.check();
    await expect(page.getByText('已选 1 票', { exact: true })).toBeVisible();
    await expect(batchButton).toBeEnabled();
    await page.getByRole('button', { name: '清空选择', exact: true }).click();
    await expect(selectFirst).not.toBeChecked();
    await expect(page.getByText('已选 1 票', { exact: true })).toHaveCount(0);
    await expect(batchButton).toBeDisabled();

    await selectFirst.check();
    await selectSecond.check();
    await expect(page.getByText('已选 2 票', { exact: true })).toBeVisible();
    await batchButton.click();
    const batchModal = modalWithHeading(page, '批量改派库位（2 票）');
    await expect(batchModal).toBeVisible();
    await expect(
      batchModal.getByLabel(`候选票货 ${first.ticket_no}`, { exact: true }),
    ).toBeChecked();
    await expect(
      batchModal.getByLabel(`候选票货 ${second.ticket_no}`, { exact: true }),
    ).toBeChecked();
    const targetSelect = batchModal.getByLabel('目标库位');
    await expect
      .poll(async () => targetSelect.locator('option').count(), { timeout: 10000 })
      .toBeGreaterThan(1);
    await targetSelect.selectOption(String(target.bin_id));
    await batchModal.getByLabel('改派库位原因').fill(reason);
    await batchModal
      .getByRole('button', { name: '确认批量改派库位', exact: true })
      .click();

    await expect(
      page.getByText('批量改派库位完成：成功 2 票。', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await expect(batchModal).toHaveCount(0);
    for (const ticket of [first, second]) {
      await expect
        .poll(async () => (await api.getTicket(ticket.ticket_id)).bin_id)
        .toBe(target.bin_id);
      const moves = await getTicketMoves(api, ticket.ticket_id);
      expect(moves[0]).toMatchObject({ to_bin_id: target.bin_id, reason });
    }
    await expect(selectFirst).not.toBeChecked();
    await expect(selectSecond).not.toBeChecked();
    await expect(
      page.getByLabel('全选当前页', { exact: true }),
    ).not.toBeChecked();
  } finally {
    await api.dispose();
  }
});

test('I05 批量改派：混船确认返回不提交，继续后成功', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const inStock = await listInventoryTickets(api, { status: 'IN_STOCK' });
    const first = (inStock.items || [])[0];
    const second = (inStock.items || []).find(
      (row) => row.ticket_id !== first?.ticket_id && row.ship_no !== first?.ship_no,
    );
    expect(first && second, '需要两张不同船号的 IN_STOCK 票货').toBeTruthy();
    const bins = requireOk(
      await api.rawGet(`/shipyard/inventory/bins?warehouse_id=${WAREHOUSE_ID}`),
      '读取库位',
    ).bins;
    const currentBins = new Set([first.bin_id, second.bin_id]);
    const target = bins.find(
      (bin) => bin.is_active !== false
        && !currentBins.has(bin.bin_id)
        && bin.zone_type !== 'QUARANTINE'
        && (bin.mapped_ship_nos || []).length === 0,
    ) || bins.find(
      (bin) => bin.is_active !== false
        && !currentBins.has(bin.bin_id)
        && bin.zone_type !== 'QUARANTINE',
    );
    expect(target).toBeTruthy();
    const reason = `B89 I05 混船批量 ${uniqueSuffix()}`;
    const moveRequests = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const { pathname } = new URL(request.url());
      if (/\/api\/shipyard\/inventory\/tickets\/[^/]+\/move$/.test(pathname)) {
        moveRequests.push(pathname);
      }
    });

    await openInventory(page, 'admin');
    await page.getByLabel(`选择票货 ${first.ticket_no}`, { exact: true }).check();
    await page.getByLabel(`选择票货 ${second.ticket_no}`, { exact: true }).check();
    await page.getByRole('button', { name: '批量改派库位', exact: true }).click();
    const batchModal = modalWithHeading(page, '批量改派库位（2 票）');
    await expect(batchModal).toBeVisible();
    const targetSelect = batchModal.getByLabel('目标库位');
    await expect
      .poll(async () => targetSelect.locator('option').count(), { timeout: 10000 })
      .toBeGreaterThan(1);
    await targetSelect.selectOption(String(target.bin_id));
    await batchModal.getByLabel('改派库位原因').fill(reason);
    const submit = batchModal.getByRole('button', {
      name: '确认批量改派库位',
      exact: true,
    });

    await submit.click();
    const mixed = batchModal.getByRole('alertdialog');
    await expect(mixed).toBeVisible();
    await expect(mixed).toContainText('混船确认');
    await expect(mixed).toContainText(first.ship_no);
    await expect(mixed).toContainText(second.ship_no);
    expect(moveRequests).toHaveLength(0);
    await mixed.getByRole('button', { name: '返回', exact: true }).click();
    await expect(mixed).toHaveCount(0);
    await expect(batchModal).toBeVisible();
    expect(moveRequests).toHaveLength(0);
    expect((await api.getTicket(first.ticket_id)).bin_id).toBe(first.bin_id);
    expect((await api.getTicket(second.ticket_id)).bin_id).toBe(second.bin_id);

    await submit.click();
    await expect(mixed).toBeVisible();
    await mixed.getByRole('button', { name: '确认继续', exact: true }).click();
    await expect(
      page.getByText('批量改派库位完成：成功 2 票。', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await expect(batchModal).toHaveCount(0);
    await expect.poll(() => moveRequests.length).toBe(2);
    for (const ticket of [first, second]) {
      await expect
        .poll(async () => (await api.getTicket(ticket.ticket_id)).bin_id)
        .toBe(target.bin_id);
      const moves = await getTicketMoves(api, ticket.ticket_id);
      expect(moves[0]).toMatchObject({ to_bin_id: target.bin_id, reason });
    }
  } finally {
    await api.dispose();
  }
});

test('I05 批量改派：部分失败时保留弹窗并列出失败票货', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const inStock = await listInventoryTickets(api, { status: 'IN_STOCK' });
    // Use two tickets of the same vessel so this case exercises the partial
    // failure result without being diverted into the mixed-ship prompt.
    const byShip = new Map();
    for (const row of inStock.items || []) {
      if (!byShip.has(row.ship_no)) byShip.set(row.ship_no, []);
      byShip.get(row.ship_no).push(row);
    }
    const sameShipPair = Array.from(byShip.values()).find((rows) => rows.length >= 2);
    const [first, second] = sameShipPair || [];
    expect(first && second, '需要同船两张 IN_STOCK 票货').toBeTruthy();
    const bins = requireOk(
      await api.rawGet(`/shipyard/inventory/bins?warehouse_id=${WAREHOUSE_ID}`),
      '读取库位',
    ).bins;
    const currentBins = new Set([first.bin_id, second.bin_id]);
    const target = bins.find(
      (bin) => bin.is_active !== false
        && !currentBins.has(bin.bin_id)
        && bin.zone_type !== 'QUARANTINE',
    );
    expect(target).toBeTruthy();
    const reason = `B89 I05 部分失败 ${uniqueSuffix()}`;

    await openInventory(page, 'admin');
    await page.getByLabel(`选择票货 ${first.ticket_no}`, { exact: true }).check();
    await page.getByLabel(`选择票货 ${second.ticket_no}`, { exact: true }).check();
    await page.getByRole('button', { name: '批量改派库位', exact: true }).click();
    const batchModal = modalWithHeading(page, '批量改派库位（2 票）');
    await expect(batchModal).toBeVisible();
    const targetSelect = batchModal.getByLabel('目标库位');
    await expect
      .poll(async () => targetSelect.locator('option').count(), { timeout: 10000 })
      .toBeGreaterThan(1);
    await targetSelect.selectOption(String(target.bin_id));
    await batchModal.getByLabel('改派库位原因').fill(reason);

    // Make one selected ticket fail: move it into the target bin through the
    // API while the modal still holds the old snapshot, so the server answers
    // ticket_move_noop for that ticket only.
    await moveTicketViaApi(
      api,
      second.ticket_id,
      target.bin_id,
      `B89 I05 失败夹具 ${uniqueSuffix()}`,
    );
    await batchModal
      .getByRole('button', { name: '确认批量改派库位', exact: true })
      .click();

    await expect(
      batchModal.getByText('批量改派库位完成：成功 1 票，失败 1 票。', {
        exact: true,
      }),
    ).toBeVisible({ timeout: 15000 });
    const failures = batchModal.getByLabel('失败票货（1 票）', { exact: true });
    await expect(failures).toBeVisible();
    const failureText = await failures.inputValue();
    expect(failureText).toContain(
      `${second.ticket_no}: 目标库位与当前库位相同 → 换一个库位。`,
    );
    await expect(
      batchModal.getByRole('button', { name: '确认批量改派库位', exact: true }),
    ).toHaveCount(0);
    expect((await api.getTicket(first.ticket_id)).bin_id).toBe(target.bin_id);
    expect((await api.getTicket(second.ticket_id)).bin_id).toBe(target.bin_id);

    await batchModal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(batchModal).toHaveCount(0);
    await expect(
      page.getByLabel(`选择票货 ${first.ticket_no}`, { exact: true }),
    ).not.toBeChecked();
    await expect(
      page.getByLabel(`选择票货 ${second.ticket_no}`, { exact: true }),
    ).not.toBeChecked();
  } finally {
    await api.dispose();
  }
});

test('I08 隔离退厂：原因必填，REJECT 后票货 CANCELLED 并记录原因', async ({
  page,
}) => {
  const api = await createApi('admin');
  try {
    await api.ensureQuarantineBin();
    let source;
    try {
      source = await pickTicket(
        api,
        (row) => row.status === 'IN_STOCK'
          && row.pallet_count > 0
          && Number(row.on_hand_quantity) > 2,
        'I08 隔离源票货',
      );
    } catch {
      source = await pickTicket(
        api,
        (row) => row.status === 'IN_STOCK'
          && row.pallet_count > 0
          && Number(row.on_hand_quantity) > 1,
        'I08 隔离源票货（备选）',
      );
    }
    const sourceBefore = await api.getTicket(source.ticket_id);
    const seeded = requireOk(
      await api.rawPost(`/shipyard/inbound/tickets/${source.ticket_id}/quarantine`, {
        quantity: 1,
        reason: `B89 I08 隔离种子 ${uniqueSuffix()}`,
      }),
      '创建隔离票夹具',
    );
    const quarantined = seeded.quarantine;
    expect(quarantined.status).toBe('QUARANTINED');
    const sourceAfter = await api.getTicket(source.ticket_id);
    expect(Number(sourceAfter.on_hand_quantity)).toBe(
      Number(sourceBefore.on_hand_quantity) - 1,
    );

    await openInventory(page, 'admin');
    await page
      .locator('.filter-bar')
      .getByLabel('状态', { exact: true })
      .selectOption('QUARANTINED');
    await page.getByLabel('搜索票货').fill(quarantined.ticket_no);
    const row = ticketRow(page, quarantined.ticket_no);
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.getByRole('button', { name: '退厂', exact: true }).click();
    const rejectModal = modalWithHeading(
      page,
      `隔离处置 · 退厂 ${quarantined.ticket_no}`,
    );
    await expect(rejectModal).toBeVisible();
    const submit = rejectModal.getByRole('button', {
      name: '确认退厂',
      exact: true,
    });

    await submit.click();
    await expect(rejectModal.getByRole('alert')).toContainText(
      '请填写处置原因 → 补全后再提交。',
    );
    expect((await api.getTicket(quarantined.ticket_id)).status).toBe('QUARANTINED');

    const reason = `B89 I08 退厂 ${uniqueSuffix()}`;
    await rejectModal.getByLabel('处置原因').fill(reason);
    await submit.click();
    await expect(page.getByText('已退厂。', { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await expect(rejectModal).toHaveCount(0);
    await expect
      .poll(async () => (await api.getTicket(quarantined.ticket_id)).status, {
        timeout: 10000,
      })
      .toBe('CANCELLED');
    const after = await api.getTicket(quarantined.ticket_id);
    expect(Number(after.on_hand_quantity)).toBe(0);
    for (const pallet of after.pallets || []) {
      expect(pallet.status).toBe('OUTBOUND');
    }
    await expect(ticketRow(page, quarantined.ticket_no)).toHaveCount(0);

    const audit = requireOk(
      await api.rawGet(
        '/admin/audit-log?action_type=SHIPYARD_TICKET_QUARANTINE_RESOLVED&per_page=1000',
      ),
      '读取隔离处置审计记录',
    );
    const entry = (audit.entries || []).find(
      (item) => item.details?.ticket_no === quarantined.ticket_no,
    );
    expect(entry, '审计日志里没有该隔离票的处置记录').toBeTruthy();
    expect(entry.details.decision).toBe('REJECT');
    expect(entry.details.reason).toBe(reason);
  } finally {
    await api.dispose();
  }
});

test('I09 盘点：区域必选、实盘未录全报错、保存提交后锁定', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const fixture = await createZoneWithBins(api, 'B89I09');
    const ticket = await pickTicket(
      api,
      (row) => row.status === 'IN_STOCK' && Number(row.on_hand_quantity) > 0,
      'I09 盘点票货',
    );
    await moveTicketViaApi(
      api,
      ticket.ticket_id,
      fixture.bins[0].bin_id,
      `B89 I09 夹具移库 ${uniqueSuffix()}`,
    );
    const note = `B89 I09 盘点 ${uniqueSuffix()}`;

    await openInventory(page, 'admin');
    await page.getByRole('button', { name: '发起盘点', exact: true }).click();
    const createModal = modalWithHeading(page, '发起盘点');
    await expect(createModal).toBeVisible();
    const createSubmit = createModal.getByRole('button', {
      name: '创建盘点单',
      exact: true,
    });
    await createSubmit.click();
    await expect(createModal.getByRole('alert')).toContainText(
      '请选择盘点区域 → 选好区域后再创建。',
    );
    await createModal
      .getByLabel('盘点区域')
      .selectOption(String(fixture.zone.zone_id));
    await createModal.getByLabel('备注').fill(note);
    await createSubmit.click();

    const countModal = modalWithHeading(page, `盘点单 ${fixture.zoneLabel}`);
    await expect(countModal).toBeVisible({ timeout: 15000 });
    await expect(countModal.getByText('DRAFT', { exact: true })).toBeVisible();
    const count = await findCountByNote(api, note);
    expect(count, 'API 查不到 UI 新建的盘点单').toBeTruthy();
    const detail = await getCountDetail(api, count.count_id);
    expect(detail.lines).toHaveLength(1);
    const line = detail.lines[0];
    expect(line.ticket_no).toBe(ticket.ticket_no);

    await countModal.getByRole('button', { name: '提交复核', exact: true }).click();
    await expect(countModal.getByRole('alert')).toContainText(
      '还有 1 行未录入实盘 → 补齐后再提交。',
    );
    expect((await getCountDetail(api, count.count_id)).session.status).toBe('DRAFT');

    const countedValue = Number(line.expected_quantity) + 1;
    const input = countModal.getByLabel(`实盘数量 ${line.ticket_no}`, {
      exact: true,
    });
    await expect(input).toBeVisible();
    await input.fill(String(countedValue));
    await countModal.getByRole('button', { name: '保存实盘', exact: true }).click();
    await expect(countModal.getByText('实盘数已保存。', { exact: true })).toBeVisible();
    await expect
      .poll(async () => Number(
        (await getCountDetail(api, count.count_id)).lines[0].counted_quantity,
      ))
      .toBe(countedValue);

    await countModal.getByRole('button', { name: '提交复核', exact: true }).click();
    await expect(
      countModal.getByText('已提交复核，明细已锁定。', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await expect
      .poll(async () => (await getCountDetail(api, count.count_id)).session.status)
      .toBe('SUBMITTED');
    await expect(
      countModal.getByLabel(`实盘数量 ${line.ticket_no}`, { exact: true }),
    ).toHaveCount(0);
    await expect(
      countModal.getByRole('button', { name: '保存实盘', exact: true }),
    ).toHaveCount(0);
    await expect(
      countModal.getByRole('button', { name: '提交复核', exact: true }),
    ).toHaveCount(0);

    const lockedWrite = await api.rawJson(
      'PUT',
      `/shipyard/inventory/counts/${count.count_id}/lines?warehouse_id=${WAREHOUSE_ID}`,
      { lines: [{ line_id: line.line_id, counted_quantity: countedValue + 1 }] },
    );
    expect(lockedWrite.status).toBe(409);
    expect(lockedWrite.body?.error).toBe('count_not_editable');
    const lockedDetail = await getCountDetail(api, count.count_id);
    expect(lockedDetail.session.status).toBe('SUBMITTED');
    expect(Number(lockedDetail.lines[0].counted_quantity)).toBe(countedValue);
  } finally {
    await api.dispose();
  }
});

test('I10 盘点确认调整：有差异写入并提示 applied/skipped', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const fixture = await createZoneWithBins(api, 'B89I10A');
    const pool = (await listInventoryTickets(api, { status: 'IN_STOCK' })).items || [];
    const first = pool[0];
    const second = pool[1];
    expect(first && second, '需要两张 IN_STOCK 票货做盘点差异').toBeTruthy();
    await moveTicketViaApi(
      api,
      first.ticket_id,
      fixture.bins[0].bin_id,
      `B89 I10 夹具移库 ${uniqueSuffix()}`,
    );
    await moveTicketViaApi(
      api,
      second.ticket_id,
      fixture.bins[0].bin_id,
      `B89 I10 夹具移库 ${uniqueSuffix()}`,
    );
    const note = `B89 I10 确认调整 ${uniqueSuffix()}`;
    const created = await createCountViaApi(api, {
      zoneId: fixture.zone.zone_id,
      note,
      fill: (line) => (line.ticket_no === first.ticket_no
        ? Number(line.expected_quantity) + 1
        : Number(line.expected_quantity)),
      submit: true,
    });
    expect(created.detail.session.status).toBe('SUBMITTED');
    expect(created.detail.lines).toHaveLength(2);
    const appliedLine = created.detail.lines.find(
      (line) => line.ticket_no === first.ticket_no,
    );
    const skippedLine = created.detail.lines.find(
      (line) => line.ticket_no === second.ticket_no,
    );
    expect(appliedLine && skippedLine).toBeTruthy();

    await openInventory(page, 'admin');
    const row = countRow(page, fixture.zone.zone_code);
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.click();
    const countModal = modalWithHeading(page, `盘点单 ${fixture.zoneLabel}`);
    await expect(countModal).toBeVisible();
    await expect(
      countModal.getByText('SUBMITTED', { exact: true }),
    ).toBeVisible();
    await countModal.getByRole('button', { name: '确认调整', exact: true }).click();
    const confirm = countModal.getByTestId('count-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(
      '确认后将按账面差异写入库存调整流水并覆盖库存，操作不可撤销。',
    );
    await confirm
      .getByRole('button', { name: '确认执行', exact: true })
      .click();
    await expect(
      countModal.getByText('已调整 1 行，跳过 1 行。', { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await expect(
      countModal.getByText('APPROVED', { exact: true }),
    ).toBeVisible();

    const after = await getCountDetail(api, created.countId);
    expect(after.session.status).toBe('APPROVED');
    const appliedAfter = after.lines.find(
      (line) => line.ticket_no === first.ticket_no,
    );
    const skippedAfter = after.lines.find(
      (line) => line.ticket_no === second.ticket_no,
    );
    expect(Number(appliedAfter.variance_quantity)).toBe(1);
    expect(Number(skippedAfter.variance_quantity)).toBe(0);
    const appliedTicket = await api.getTicket(first.ticket_id);
    expect(Number(appliedTicket.on_hand_quantity)).toBe(
      Number(appliedLine.expected_quantity) + 1,
    );
    expect(appliedTicket.status).toBe('IN_STOCK');
    const skippedTicket = await api.getTicket(second.ticket_id);
    expect(Number(skippedTicket.on_hand_quantity)).toBe(
      Number(skippedLine.expected_quantity),
    );
  } finally {
    await api.dispose();
  }
});

test('I10 盘点取消：DRAFT/SUBMITTED 二次确认，返回不提交', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const fixtureDraft = await createZoneWithBins(api, 'B89I10D');
    const fixtureSubmitted = await createZoneWithBins(api, 'B89I10S');
    const pool = (await listInventoryTickets(api, { status: 'IN_STOCK' })).items || [];
    const draftTicket = pool[0];
    const submittedTicket = pool[1];
    expect(draftTicket && submittedTicket, '需要两张 IN_STOCK 票货').toBeTruthy();
    await moveTicketViaApi(
      api,
      draftTicket.ticket_id,
      fixtureDraft.bins[0].bin_id,
      `B89 I10 DRAFT 夹具移库 ${uniqueSuffix()}`,
    );
    await moveTicketViaApi(
      api,
      submittedTicket.ticket_id,
      fixtureSubmitted.bins[0].bin_id,
      `B89 I10 SUBMITTED 夹具移库 ${uniqueSuffix()}`,
    );
    const draftCount = await createCountViaApi(api, {
      zoneId: fixtureDraft.zone.zone_id,
      note: `B89 I10 草稿 ${uniqueSuffix()}`,
    });
    const submittedCount = await createCountViaApi(api, {
      zoneId: fixtureSubmitted.zone.zone_id,
      note: `B89 I10 待确认 ${uniqueSuffix()}`,
      fill: (line) => Number(line.expected_quantity),
      submit: true,
    });
    expect(draftCount.detail.session.status).toBe('DRAFT');
    expect(submittedCount.detail.session.status).toBe('SUBMITTED');

    const cancelRequests = [];
    page.on('request', (request) => {
      if (request.method() !== 'POST') return;
      const { pathname } = new URL(request.url());
      if (/\/api\/shipyard\/inventory\/counts\/[^/]+\/cancel$/.test(pathname)) {
        cancelRequests.push(pathname);
      }
    });

    await openInventory(page, 'admin');

    async function cancelWithSecondConfirm(zoneCode, zoneLabel, statusLabel) {
      const row = countRow(page, zoneCode);
      await expect(row).toBeVisible({ timeout: 15000 });
      await row.click();
      const countModal = modalWithHeading(page, `盘点单 ${zoneLabel}`);
      await expect(countModal).toBeVisible();
      await expect(countModal.getByText(statusLabel, { exact: true })).toBeVisible();
      const before = cancelRequests.length;

      await countModal
        .getByRole('button', { name: '取消盘点', exact: true })
        .click();
      const confirm = countModal.getByTestId('count-confirm');
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText(
        '取消后本次盘点作废，不会写入任何库存流水。',
      );
      expect(cancelRequests).toHaveLength(before);
      await confirm.getByRole('button', { name: '返回', exact: true }).click();
      await expect(confirm).toHaveCount(0);
      await expect(countModal.getByText(statusLabel, { exact: true })).toBeVisible();
      expect(cancelRequests).toHaveLength(before);

      await countModal
        .getByRole('button', { name: '取消盘点', exact: true })
        .click();
      await expect(confirm).toBeVisible();
      await confirm
        .getByRole('button', { name: '确认执行', exact: true })
        .click();
      await expect(
        countModal.getByText('盘点单已取消。', { exact: true }),
      ).toBeVisible({ timeout: 15000 });
      await expect(
        countModal.getByText('CANCELLED', { exact: true }),
      ).toBeVisible();
      await expect.poll(() => cancelRequests.length).toBe(before + 1);
      await countModal.locator('.modal-close').click();
      await expect(countModal).toHaveCount(0);
    }

    await cancelWithSecondConfirm(
      fixtureDraft.zone.zone_code,
      fixtureDraft.zoneLabel,
      'DRAFT',
    );
    expect((await getCountDetail(api, draftCount.countId)).session.status).toBe(
      'CANCELLED',
    );
    await cancelWithSecondConfirm(
      fixtureSubmitted.zone.zone_code,
      fixtureSubmitted.zoneLabel,
      'SUBMITTED',
    );
    expect(
      (await getCountDetail(api, submittedCount.countId)).session.status,
    ).toBe('CANCELLED');
  } finally {
    await api.dispose();
  }
});

for (const role of ['outbound', 'viewer']) {
  test(`I11 只读角色 ${role.toUpperCase()} 无写入口且可查看列表、详情与盘点单`, async ({
    page,
  }) => {
    const api = await createApi('admin');
    try {
      const fixture = await createZoneWithBins(api, `B89I11${role.toUpperCase()}`);
      const ticket = await pickTicket(
        api,
        (row) => row.status === 'IN_STOCK' && Number(row.on_hand_quantity) > 0,
        `I11 ${role} 票货`,
      );
      await moveTicketViaApi(
        api,
        ticket.ticket_id,
        fixture.bins[0].bin_id,
        `B89 I11 夹具移库 ${uniqueSuffix()}`,
      );
      await createCountViaApi(api, {
        zoneId: fixture.zone.zone_id,
        note: `B89 I11 ${role} ${uniqueSuffix()}`,
      });

      await openInventory(page, role);
      await expect(
        page.getByLabel('全选当前页', { exact: true }),
      ).toHaveCount(0);
      await expect(page.getByLabel(/^选择票货 /)).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '批量改派库位', exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '发起盘点', exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '隔离', exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '合格回库', exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '退厂', exact: true }),
      ).toHaveCount(0);
      await expect(
        page.locator('section.shipyard-ticket-list table input[type="checkbox"]'),
      ).toHaveCount(0);

      await page.getByLabel('搜索票货').fill(ticket.ticket_no);
      const row = ticketRow(page, ticket.ticket_no);
      await expect(row).toBeVisible({ timeout: 15000 });
      await row.click();
      const detailModal = modalWithHeading(page, `票货 ${ticket.ticket_no}`);
      await expect(detailModal).toBeVisible();
      await expect(
        detailModal.getByText(ticket.ticket_no, { exact: true }).first(),
      ).toBeVisible();
      await expect(
        detailModal.getByRole('button', { name: '拆票', exact: true }),
      ).toHaveCount(0);
      await expect(
        detailModal.getByRole('button', { name: '改派区域', exact: true }),
      ).toHaveCount(0);
      await detailModal.locator('.modal-close').click();
      await expect(detailModal).toHaveCount(0);

      const cRow = countRow(page, fixture.zone.zone_code);
      await expect(cRow).toBeVisible({ timeout: 15000 });
      await cRow.click();
      const countModal = modalWithHeading(page, `盘点单 ${fixture.zoneLabel}`);
      await expect(countModal).toBeVisible();
      await expect(
        countModal.getByText('DRAFT', { exact: true }),
      ).toBeVisible();
      await expect(
        countModal.getByText(ticket.ticket_no, { exact: true }).first(),
      ).toBeVisible();
      await expect(countModal.getByRole('textbox')).toHaveCount(0);
      await expect(
        countModal.getByRole('button', { name: '保存实盘', exact: true }),
      ).toHaveCount(0);
      await expect(
        countModal.getByRole('button', { name: '提交复核', exact: true }),
      ).toHaveCount(0);
      await expect(
        countModal.getByRole('button', { name: '确认调整', exact: true }),
      ).toHaveCount(0);
      await expect(
        countModal.getByRole('button', { name: '取消盘点', exact: true }),
      ).toHaveCount(0);
      await expect(
        countModal.getByRole('button', { name: '关闭', exact: true }),
      ).toBeVisible();
    } finally {
      await api.dispose();
    }
  });
}

import { test, expect } from '@playwright/test';
import { ACCOUNTS, loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  fieldAfterLabel,
  loginWithPassword,
  modalByTitle,
  tableRow,
  uniqueSuffix,
} from './settings-helpers.js';

// F158 S03-S05: master data, users and audit log.
// S01 and S02 (shipyard settings) and the old manager landing test were removed
// together with the legacy ticket pages. These remaining flows still cover the
// generic admin pages from the new pre-warehouse default landing.
// Every write goes through the real admin UI; createApi only picks fixtures,
// reads rows back, and seeds enough audit rows for pagination. The dev
// database is restored by tools/e2e_ui/run.ps1 after the run.

async function adminUsers(api) {
  const result = await api.rawGet('/admin/users?per_page=1000');
  expect(result.status, result.text).toBe(200);
  return result.body?.users || [];
}

test('S03 基础数据：仓库/库位/区域三 tab 加载、增删改与校验', async ({ page }) => {
  const api = await createApi(ACCOUNTS.admin);
  try {
    const suffix = uniqueSuffix();
    await loginAs(page, 'admin');
    await page.getByRole('link', { name: '基础数据', exact: true }).click();
    await expect(page).toHaveURL(/\/data\/warehouses$/);

    const tabs = page.locator('.data-tabs');
    await expect(tabs.getByRole('link', { name: '仓库', exact: true })).toBeVisible();
    await expect(tabs.getByRole('link', { name: '库位', exact: true })).toBeVisible();
    await expect(tabs.getByRole('link', { name: '区域', exact: true })).toBeVisible();
    await expect(
      page.getByRole('heading', { name: '仓库', exact: true }),
    ).toBeVisible();

    // ── Warehouse tab: required-field validations + create/edit/delete ──
    const warehouseCode = `E89W-${suffix}`.toUpperCase();
    const warehouseName = `E89 仓库 ${suffix}`;
    await page
      .getByRole('button', { name: '新建仓库', exact: true })
      .click();
    let modal = modalByTitle(page, '新建仓库');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.form-error')).toContainText('名称为必填项');
    await fieldAfterLabel(modal, '名称').fill(warehouseName);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.form-error')).toContainText('编码为必填项');
    await fieldAfterLabel(modal, '编码').fill(warehouseCode);
    await fieldAfterLabel(modal, '地址').fill('E89 测试地址');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    const warehouseRow = tableRow(page, warehouseCode);
    await expect(warehouseRow).toBeVisible();
    await expect(warehouseRow).toContainText(warehouseName);

    let warehouseList = await api.rawGet('/admin/warehouses');
    expect(warehouseList.status, warehouseList.text).toBe(200);
    expect(
      (warehouseList.body.warehouses || []).find(
        (warehouse) => warehouse.warehouse_code === warehouseCode,
      ),
    ).toMatchObject({
      warehouse_name: warehouseName,
      address: 'E89 测试地址',
    });

    const editedWarehouseName = `${warehouseName}-改`;
    await warehouseRow
      .getByRole('button', { name: '编辑', exact: true })
      .click();
    modal = modalByTitle(page, '编辑仓库');
    await expect(modal).toBeVisible();
    await fieldAfterLabel(modal, '名称').fill(editedWarehouseName);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(warehouseRow).toContainText(editedWarehouseName);
    warehouseList = await api.rawGet('/admin/warehouses');
    expect(
      (warehouseList.body.warehouses || []).find(
        (warehouse) => warehouse.warehouse_code === warehouseCode,
      )?.warehouse_name,
    ).toBe(editedWarehouseName);

    await warehouseRow
      .getByRole('button', { name: '删除', exact: true })
      .click();
    modal = modalByTitle(page, '确认删除');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '删除', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(warehouseRow).toHaveCount(0);
    warehouseList = await api.rawGet('/admin/warehouses');
    expect(
      (warehouseList.body.warehouses || []).some(
        (warehouse) => warehouse.warehouse_code === warehouseCode,
      ),
    ).toBe(false);

    // ── Bins tab: validation + create/edit/delete + empty/pagination ──
    await tabs.getByRole('link', { name: '库位', exact: true }).click();
    await expect(page).toHaveURL(/\/data\/bins$/);
    await expect(
      page.getByRole('heading', { name: '库位', exact: true }),
    ).toBeVisible();

    const zonesResponse = await api.rawGet(
      '/admin/zones?warehouse_id=1&per_page=1000',
    );
    expect(zonesResponse.status, zonesResponse.text).toBe(200);
    const zoneForBin = (zonesResponse.body.zones || []).find(
      (zone) => zone.is_active !== false,
    );
    expect(zoneForBin, '需要一个可用区域用于新建库位').toBeTruthy();

    const binCode = `E89B-${suffix}`.toUpperCase();
    await page.getByRole('button', { name: '新建库位', exact: true }).click();
    modal = modalByTitle(page, '新建库位');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.form-error')).toContainText('validation_error');
    await fieldAfterLabel(modal, '库位编码').fill(binCode);
    await fieldAfterLabel(modal, '条码').fill(binCode);
    await fieldAfterLabel(modal, '类型').selectOption('Staging');
    await fieldAfterLabel(modal, '区域').selectOption(String(zoneForBin.zone_id));
    await fieldAfterLabel(modal, '巷道').fill('A01');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const binSearch = page.getByPlaceholder('按库位编码或条码搜索');
    await binSearch.fill(binCode);
    const binRow = tableRow(page, binCode);
    await expect(binRow).toBeVisible();
    let binsResponse = await api.rawGet(
      `/admin/bins?warehouse_id=1&q=${encodeURIComponent(binCode)}&per_page=50`,
    );
    expect(binsResponse.status, binsResponse.text).toBe(200);
    expect(
      (binsResponse.body.bins || []).find((bin) => bin.bin_code === binCode),
    ).toMatchObject({
      bin_type: 'Staging',
      zone_id: zoneForBin.zone_id,
      aisle: 'A01',
    });

    await binRow.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, `编辑库位 ${binCode}`);
    await expect(modal).toBeVisible();
    await fieldAfterLabel(modal, '巷道').fill('A89');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(binRow).toContainText('A89');
    binsResponse = await api.rawGet(
      `/admin/bins?warehouse_id=1&q=${encodeURIComponent(binCode)}&per_page=50`,
    );
    expect(
      (binsResponse.body.bins || []).find((bin) => bin.bin_code === binCode)
        ?.aisle,
    ).toBe('A89');

    await binRow.getByRole('button', { name: '删除', exact: true }).click();
    modal = modalByTitle(page, `删除库位 ${binCode}？`);
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '删除', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByText('暂无记录', { exact: true })).toBeVisible();
    binsResponse = await api.rawGet(
      `/admin/bins?warehouse_id=1&q=${encodeURIComponent(binCode)}&per_page=50`,
    );
    expect(
      (binsResponse.body.bins || []).some((bin) => bin.bin_code === binCode),
    ).toBe(false);

    await binSearch.fill('');
    const binsPageOne = await api.rawGet(
      '/admin/bins?warehouse_id=1&page=1&per_page=50',
    );
    expect(binsPageOne.status, binsPageOne.text).toBe(200);
    const binTotal = Number(binsPageOne.body.total);
    const binPages = Number(binsPageOne.body.pages);
    const pagination = page.locator('.pagination');
    await expect(pagination).toContainText(
      `第 1 / ${binPages} 页（共 ${binTotal} 条）`,
    );
    if (binPages > 1) {
      await pagination
        .getByRole('button', { name: '下一页', exact: true })
        .click();
      await expect(pagination).toContainText(
        `第 2 / ${binPages} 页（共 ${binTotal} 条）`,
      );
      await pagination
        .getByRole('button', { name: '上一页', exact: true })
        .click();
      await expect(pagination).toContainText(
        `第 1 / ${binPages} 页（共 ${binTotal} 条）`,
      );
    }

    // ── Zones tab: current types (no QUARANTINE) + validation + create/edit/delete ──
    await tabs.getByRole('link', { name: '区域', exact: true }).click();
    await expect(page).toHaveURL(/\/data\/zones$/);
    await expect(
      page.getByRole('heading', { name: '区域', exact: true }),
    ).toBeVisible();

    const zoneCode = `E89Z-${suffix}`.toUpperCase();
    const zoneName = `E89 区域 ${suffix}`;
    await page.getByRole('button', { name: '新建区域', exact: true }).click();
    modal = modalByTitle(page, '新建区域');
    await expect(modal).toBeVisible();
    const zoneTypeSelect = fieldAfterLabel(modal, '类型');
    await expect(zoneTypeSelect.locator('option[value="QUARANTINE"]')).toHaveCount(0);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.locator('.form-error')).toContainText('validation_error');
    await fieldAfterLabel(modal, '区域编码').fill(zoneCode);
    await fieldAfterLabel(modal, '区域名称').fill(zoneName);
    await zoneTypeSelect.selectOption('STORAGE');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const zoneRow = tableRow(page, zoneCode);
    await expect(zoneRow).toBeVisible();
    await expect(zoneRow).toContainText('STORAGE');
    let zonesList = await api.rawGet(
      '/admin/zones?warehouse_id=1&per_page=1000',
    );
    expect(zonesList.status, zonesList.text).toBe(200);
    expect(
      (zonesList.body.zones || []).find((zone) => zone.zone_code === zoneCode),
    ).toMatchObject({
      zone_name: zoneName,
      zone_type: 'STORAGE',
      is_active: true,
    });

    const editedZoneName = `${zoneName}-改`;
    await zoneRow.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, '编辑区域');
    await expect(modal).toBeVisible();
    await fieldAfterLabel(modal, '区域名称').fill(editedZoneName);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(zoneRow).toContainText(editedZoneName);

    await zoneRow.getByRole('button', { name: '删除', exact: true }).click();
    modal = modalByTitle(page, `删除区域 ${zoneCode}？`);
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '删除', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(zoneRow).toHaveCount(0);
    zonesList = await api.rawGet(
      '/admin/zones?warehouse_id=1&per_page=1000',
    );
    expect(
      (zonesList.body.zones || []).some((zone) => zone.zone_code === zoneCode),
    ).toBe(false);
  } finally {
    await api.dispose();
  }
});

test('S04 用户：新建与页面权限、编辑、重置密码、删除与不能删自己', async ({ page }) => {
  const api = await createApi(ACCOUNTS.admin);
  try {
    const suffix = uniqueSuffix();
    const username = `e89_user_${suffix}`;
    const fullName = `E89 用户 ${suffix}`;
    const updatedFullName = `${fullName}-改`;
    const initialPassword = 'InitPass89a!';
    const newPassword = 'ResetPass89b!';

    await loginAs(page, 'admin');
    await page.getByRole('link', { name: '用户', exact: true }).click();
    await expect(page).toHaveURL(/\/users$/);
    await expect(
      page.getByRole('heading', { name: '用户', exact: true }),
    ).toBeVisible();

    await page
      .getByRole('button', { name: '新建用户', exact: true })
      .click();
    let modal = modalByTitle(page, '新建用户');
    await expect(modal).toBeVisible();
    await fieldAfterLabel(modal, '用户名').fill(username);
    await fieldAfterLabel(modal, '姓名').fill(fullName);
    await fieldAfterLabel(modal, '密码').fill(initialPassword);
    await modal
      .getByRole('checkbox', { name: '审计日志', exact: true })
      .check();
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);

    const row = tableRow(page, username);
    await expect(row).toBeVisible();
    await expect(row).toContainText(fullName);
    const created = (await adminUsers(api)).find(
      (user) => user.username === username,
    );
    expect(created, '新用户应出现在用户列表').toBeTruthy();
    expect(created).toMatchObject({ full_name: fullName, role: 'USER' });
    const permissionsResponse = await api.rawGet(
      `/admin/users/${created.user_id}/permissions`,
    );
    expect(permissionsResponse.status, permissionsResponse.text).toBe(200);
    expect(permissionsResponse.body.page_keys).toContain('audit-log');

    // Edit: wait for the modal's permission fetch so saving does not wipe the
    // page grant that was just created.
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, '编辑用户');
    await expect(modal).toBeVisible();
    await expect(
      modal.getByRole('checkbox', { name: '审计日志', exact: true }),
    ).toBeChecked();
    await fieldAfterLabel(modal, '姓名').fill(updatedFullName);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(row).toContainText(updatedFullName);
    expect(
      (await adminUsers(api)).find((user) => user.user_id === created.user_id)
        ?.full_name,
    ).toBe(updatedFullName);
    const permissionsAfterEdit = await api.rawGet(
      `/admin/users/${created.user_id}/permissions`,
    );
    expect(permissionsAfterEdit.status, permissionsAfterEdit.text).toBe(200);
    expect(permissionsAfterEdit.body.page_keys).toContain('audit-log');

    // Reset password through the edit modal, then verify the new password
    // through the real login + /auth/me flow.
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, '编辑用户');
    await expect(modal).toBeVisible();
    await expect(
      modal.getByRole('checkbox', { name: '审计日志', exact: true }),
    ).toBeChecked();
    await fieldAfterLabel(modal, '新密码（留空则保持不变）').fill(newPassword);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    const resetLogin = await loginWithPassword(username, newPassword);
    expect(resetLogin.ok, '重置密码后应可使用新密码登录').toBe(true);
    expect(resetLogin.allowedPages).toContain('audit-log');

    await row.getByRole('button', { name: '删除', exact: true }).click();
    modal = modalByTitle(page, '删除用户');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '删除', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(row).toHaveCount(0);
    expect(
      (await adminUsers(api)).some((user) => user.username === username),
    ).toBe(false);

    // Self protection: the UI hides the delete button on the current row and
    // the backend also rejects deleting the signed-in account.
    const selfRow = tableRow(page, ACCOUNTS.admin);
    await expect(selfRow).toBeVisible();
    await expect(
      selfRow.getByRole('button', { name: '删除', exact: true }),
    ).toHaveCount(0);
    const self = (await adminUsers(api)).find(
      (user) => user.username === ACCOUNTS.admin,
    );
    expect(self).toBeTruthy();
    const deleteSelf = await api.rawJson(
      'DELETE',
      `/admin/users/${self.user_id}`,
    );
    expect(deleteSelf.status).toBe(400);
    expect(deleteSelf.body?.error).toBe('Cannot delete yourself');
  } finally {
    await api.dispose();
  }
});

test('S05 审计日志：加载、筛选、分页与只读无写入口', async ({ page }) => {
  const api = await createApi(ACCOUNTS.admin);
  try {
    const suffix = uniqueSuffix();
    const initial = await api.rawGet('/admin/audit-log?page=1&per_page=1');
    expect(initial.status, initial.text).toBe(200);
    const currentTotal = Number(initial.body?.total || 0);
    const needed = Math.max(0, 51 - currentTotal);
    for (let index = 0; index < needed; index += 1) {
      const seeded = await api.rawPost('/shipyard/bindings', {
        ship_no: `E89-AUD-${suffix.toUpperCase()}-${index}`,
        engineering_no: `E89-AUD-${index}`,
        production_drawing_no: `E89-AUD-DWG-${index}`,
        manufacturer_name: 'E89 审计分页夹具',
      });
      expect(seeded.status, `创建审计夹具失败：${seeded.text}`).toBe(201);
    }

    // One deterministic shipyard audit row whose details candidate is nested
    // under `after.ship_no` (not the legacy top-level SKU fields).
    const markerShipNo = `E89-AUD-FILTER-${suffix.toUpperCase()}`;
    const markedBinding = await api.rawPost('/shipyard/bindings', {
      ship_no: markerShipNo,
      engineering_no: `E89-AUD-FILTER-${suffix}`,
      production_drawing_no: `E89-AUD-FILTER-DWG-${suffix}`,
      manufacturer_name: 'E89 审计筛选夹具',
    });
    expect(markedBinding.status, `创建审计筛选夹具失败：${markedBinding.text}`).toBe(201);

    const auditPageOne = await api.rawGet(
      '/admin/audit-log?page=1&per_page=50&sort_by=created_at&sort_direction=desc',
    );
    expect(auditPageOne.status, auditPageOne.text).toBe(200);
    const total = Number(auditPageOne.body.total);
    const pages = Number(auditPageOne.body.pages);
    expect(total).toBeGreaterThanOrEqual(51);
    expect(pages).toBeGreaterThanOrEqual(2);

    const manifestAudit = await api.rawGet(
      '/admin/audit-log?page=1&per_page=1&action_type=SHIPYARD_INBOUND_MANIFEST_PARSED&sort_by=created_at&sort_direction=desc',
    );
    expect(manifestAudit.status, manifestAudit.text).toBe(200);
    const manifestEntry = manifestAudit.body?.entries?.[0];
    expect(manifestEntry).toBeTruthy();
    const manifestDetails = typeof manifestEntry.details === 'string'
      ? JSON.parse(manifestEntry.details)
      : manifestEntry.details;
    const manifestNo = manifestDetails?.manifest_no;
    expect(manifestNo).toBeTruthy();

    await loginAs(page, 'admin');
    await page.getByRole('link', { name: '审计日志', exact: true }).click();
    await expect(page).toHaveURL(/\/audit-log$/);
    await expect(
      page.getByRole('heading', { name: '审计日志', exact: true }),
    ).toBeVisible();

    // F93: the default landing is the full audit feed. The legacy SKU item
    // history tab must not block or hide the shipyard feed.
    await expect(
      page.getByRole('button', { name: '商品历史', exact: true }),
    ).toHaveCount(0);
    await expect(page.getByPlaceholder(/SKU/)).toHaveCount(0);
    await expect(
      page.getByRole('option', { name: '解析入库清单', exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByRole('option', { name: '票货收货', exact: true }),
    ).toHaveCount(0);

    const pagination = page.locator('.pagination');
    await expect(pagination).toContainText(
      `第 1 / ${pages} 页（共 ${total} 条）`,
    );

    // Filter by the admin username; every seeded binding write is attributed
    // to this account.
    await fieldAfterLabel(page, '用户').fill(ACCOUNTS.admin);
    const filtered = await api.rawGet(
      `/admin/audit-log?page=1&per_page=50&user_id=${encodeURIComponent(ACCOUNTS.admin)}&sort_by=created_at&sort_direction=desc`,
    );
    expect(filtered.status, filtered.text).toBe(200);
    const filteredTotal = Number(filtered.body.total);
    expect(filteredTotal).toBeGreaterThan(0);
    await expect(pagination).toContainText(`共 ${filteredTotal} 条`);
    await expect(page.locator('tbody tr').first()).toContainText(ACCOUNTS.admin);

    await page.getByRole('button', { name: '清除', exact: true }).click();
    await expect(pagination).toContainText(`共 ${total} 条`);

    await pagination
      .getByRole('button', { name: '下一页', exact: true })
      .click();
    await expect(pagination).toContainText(
      `第 2 / ${pages} 页（共 ${total} 条）`,
    );
    await pagination
      .getByRole('button', { name: '上一页', exact: true })
      .click();
    await expect(pagination).toContainText(
      `第 1 / ${pages} 页（共 ${total} 条）`,
    );

    // Shipyard actions are selectable by their raw value and the row shows a
    // localized action/entity plus an identifier pulled from details.
    await fieldAfterLabel(page, '操作')
      .selectOption('SHIPYARD_PROJECT_BINDING_CREATED');
    const bindingRow = page.locator('tbody tr')
      .filter({ hasText: markerShipNo }).first();
    await expect(bindingRow).toBeVisible();
    await expect(bindingRow).toContainText('创建船号绑定');
    await expect(bindingRow).toContainText('船号绑定');
    await expect(bindingRow).toContainText(markerShipNo);

    await fieldAfterLabel(page, '操作')
      .selectOption('SHIPYARD_INBOUND_MANIFEST_PARSED');
    const manifestRow = page.locator('tbody tr')
      .filter({ hasText: manifestNo }).first();
    await expect(manifestRow).toBeVisible();
    await expect(manifestRow).toContainText('解析入库清单');
    await expect(manifestRow).toContainText('入库清单');
    await expect(manifestRow).toContainText(manifestNo);

    // Read-only: no create/edit/delete/save entry on the page or in the
    // detail modal.
    await expect(
      page.getByRole('button', { name: /新建|编辑|删除|保存/ }),
    ).toHaveCount(0);
    const firstRow = page.locator('tbody tr').first();
    await expect(firstRow).toBeVisible();
    await firstRow.click();
    const modal = modalByTitle(page, '审计日志条目');
    await expect(modal).toBeVisible();
    await expect(
      modal.getByRole('button', { name: /新建|编辑|删除|保存/ }),
    ).toHaveCount(0);
    await modal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(modal).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});
test('F158 主管默认落到前置仓到货：无基础数据/用户入口，直达 URL 被拦回新落点', async ({ page }) => {
  await loginAs(page, 'manager');
  await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
  await expect(
    page.getByRole('heading', { name: '前置仓到货', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: '用户', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '基础数据', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '船厂库存看板', exact: true })).toHaveCount(0);

  // F158: no readable tab remains for managers, so /data falls back to the
  // new default landing instead of rendering the warehouse-data shell.
  await page.goto('/data');
  await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
  await expect(
    page.getByRole('heading', { name: '前置仓到货', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.data-tabs')).toHaveCount(0);

  for (const directPath of ['/users', '/data/warehouses', '/data/bins', '/data/zones']) {
    await page.goto(directPath);
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await expect(
      page.getByRole('heading', { name: '前置仓到货', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.data-tabs')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '用户', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: '基础数据', exact: true })).toHaveCount(0);
  }
});

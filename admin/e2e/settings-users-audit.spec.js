import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { ACCOUNTS, loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  fieldAfterLabel,
  loginWithPassword,
  modalByTitle,
  sectionByHeading,
  tableRow,
  uniqueSuffix,
  wrappedField,
} from './settings-helpers.js';

// F89 S01-S06: configuration, master data, users and audit log.
// Every write goes through the real admin UI; createApi is only used to pick
// fixtures, read rows back, and (for S05) seed enough audit rows to paginate.
// The dev database is restored by tools/e2e_ui/run.ps1 after the run.

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/126',
);

async function collectLayoutMetrics(page, targetSelector = null) {
  return page.evaluate((selector) => {
    const doc = document.documentElement;
    const target = selector ? document.querySelector(selector) : null;
    const regions = Array.from(document.querySelectorAll([
      '.settings-section .table-wrap',
      '.modal-body',
      '.shipyard-settings-modal-form',
    ].join(','))).map((element) => ({
      className: element.className,
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }));
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docScrollWidth: doc.scrollWidth,
      docClientWidth: doc.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      horizontalOverflow: doc.scrollWidth > doc.clientWidth + 1,
      target: target
        ? {
            clientWidth: target.clientWidth,
            scrollWidth: target.scrollWidth,
            clientHeight: target.clientHeight,
            scrollHeight: target.scrollHeight,
          }
        : null,
      regions,
    };
  }, targetSelector);
}

async function bindingsFor(api, shipNo, activeOnly) {
  const query = new URLSearchParams({
    ship_no: shipNo,
    active_only: String(activeOnly),
  });
  const result = await api.rawGet(`/shipyard/bindings?${query.toString()}`);
  expect(result.status, result.text).toBe(200);
  return result.body?.bindings || [];
}

async function mappingsFor(api, shipNo, activeOnly) {
  const query = new URLSearchParams({
    warehouse_id: '1',
    ship_no: shipNo,
    active_only: String(activeOnly),
  });
  const result = await api.rawGet(`/shipyard/zone-mappings?${query.toString()}`);
  expect(result.status, result.text).toBe(200);
  return result.body?.mappings || [];
}

async function adminUsers(api) {
  const result = await api.rawGet('/admin/users?per_page=1000');
  expect(result.status, result.text).toBe(200);
  return result.body?.users || [];
}

test('S01 船号绑定：新建、编辑、启停与重复冲突提示', async ({ page }) => {
  const api = await createApi(ACCOUNTS.admin);
  try {
    await loginAs(page, 'admin');
    await page
      .getByRole('link', { name: '船号与区域配置', exact: true })
      .click();
    await expect(page).toHaveURL(/\/shipyard-settings$/);

    const section = sectionByHeading(page, '全局船号 / 工程号 / 制作图绑定');
    await expect(section).toBeVisible();

    const suffix = uniqueSuffix();
    const shipNo = `E89-S01-${suffix.toUpperCase()}`;
    const engineeringNo = `ENG-${suffix}`;
    const drawingNo = `DWG-${suffix}`;
    const manufacturer = `船厂-${suffix}`;

    await expect(section.locator('.shipyard-settings-form')).toHaveCount(0);
    await section
      .getByRole('button', { name: '新增绑定', exact: true })
      .click();
    let modal = modalByTitle(page, '新增绑定');
    await expect(modal).toBeVisible();
    await wrappedField(modal, '船号').fill(shipNo);
    await wrappedField(modal, '工程号').fill(engineeringNo);
    await wrappedField(modal, '制作图编号').fill(drawingNo);
    await wrappedField(modal, '厂家').fill(manufacturer);
    await modal
      .getByRole('button', { name: '新增绑定', exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '船号绑定已创建',
    );

    const row = tableRow(section, shipNo);
    await expect(row).toBeVisible();
    await expect(row).toContainText(drawingNo);

    const activeAfterCreate = await bindingsFor(api, shipNo, true);
    expect(activeAfterCreate).toHaveLength(1);
    const created = activeAfterCreate[0];
    expect(created).toMatchObject({
      ship_no: shipNo,
      engineering_no: engineeringNo,
      production_drawing_no: drawingNo,
      manufacturer_name: manufacturer,
      status: 'ACTIVE',
    });

    // Re-submitting the same active binding overlaps the active window and
    // must surface the backend conflict inside the modal without closing it.
    await section
      .getByRole('button', { name: '新增绑定', exact: true })
      .click();
    modal = modalByTitle(page, '新增绑定');
    await expect(modal).toBeVisible();
    await wrappedField(modal, '船号').fill(shipNo);
    await wrappedField(modal, '工程号').fill(engineeringNo);
    await wrappedField(modal, '制作图编号').fill(drawingNo);
    await wrappedField(modal, '厂家').fill(manufacturer);
    await modal
      .getByRole('button', { name: '新增绑定', exact: true })
      .click();
    await expect(modal.locator('.form-error')).toContainText(
      '配置与现有生效区间或唯一规则冲突',
    );
    await expect(wrappedField(modal, '船号')).toHaveValue(shipNo);
    await expect(page.locator('.shipyard-notice-error')).toHaveCount(0);
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '取消', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(
      section.locator('tbody tr').filter({ hasText: shipNo }),
    ).toHaveCount(1);

    const updatedManufacturer = `${manufacturer}-${'超长厂家名称'.repeat(8)}`;
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, '编辑绑定');
    await expect(modal).toBeVisible();
    await expect(wrappedField(modal, '船号')).toHaveValue(shipNo);
    await wrappedField(modal, '厂家').fill(updatedManufacturer);
    await modal
      .getByRole('button', { name: '保存修改', exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '船号绑定已更新',
    );
    await expect(row).toContainText(updatedManufacturer);
    const activeAfterEdit = await bindingsFor(api, shipNo, true);
    expect(
      activeAfterEdit.find((binding) => binding.binding_id === created.binding_id)
        ?.manufacturer_name,
    ).toBe(updatedManufacturer);

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const layoutMeasurements = [];
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.evaluate(() => window.scrollTo(0, 0));
      const listMetrics = await collectLayoutMetrics(page);
      expect(listMetrics.horizontalOverflow).toBe(false);
      expect(
        listMetrics.regions.every(
          (region) => region.scrollWidth <= region.clientWidth + 1,
        ),
      ).toBe(true);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `126-list-${size.label}.png`),
      });

      await row.getByRole('button', { name: '编辑', exact: true }).click();
      modal = modalByTitle(page, '编辑绑定');
      await expect(modal).toBeVisible();
      const modalMetrics = await collectLayoutMetrics(page, '.modal');
      expect(modalMetrics.horizontalOverflow).toBe(false);
      expect(modalMetrics.target.scrollWidth).toBeLessThanOrEqual(
        modalMetrics.target.clientWidth + 1,
      );
      expect(
        modalMetrics.regions.every(
          (region) => region.scrollWidth <= region.clientWidth + 1,
        ),
      ).toBe(true);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `126-modal-${size.label}.png`),
      });
      await modal.getByRole('button', { name: '取消', exact: true }).click();
      await expect(modal).toHaveCount(0);

      layoutMeasurements.push({
        viewport: size.label,
        list: listMetrics,
        modal: modalMetrics,
      });
    }
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '126-layout-metrics.json'),
      `${JSON.stringify({
        source: 'settings-users-audit.spec.js S01',
        longManufacturer: updatedManufacturer,
        measurements: layoutMeasurements,
      }, null, 2)}\n`,
    );

    await row.getByRole('button', { name: '停用', exact: true }).click();
    await expect(page.locator('.shipyard-notice')).toContainText('绑定已停用');
    await expect(row.locator('.shipyard-status')).toHaveText('停用');
    expect(await bindingsFor(api, shipNo, true)).toEqual([]);
    const allAfterDeactivate = await bindingsFor(api, shipNo, false);
    expect(
      allAfterDeactivate.find(
        (binding) => binding.binding_id === created.binding_id,
      )?.status,
    ).toBe('INACTIVE');

    await row.getByRole('button', { name: '启用', exact: true }).click();
    await expect(page.locator('.shipyard-notice')).toContainText('绑定已启用');
    await expect(row.locator('.shipyard-status')).toHaveText('生效');
    expect(
      (await bindingsFor(api, shipNo, true)).some(
        (binding) => binding.binding_id === created.binding_id,
      ),
    ).toBe(true);
  } finally {
    await api.dispose();
  }
});

test('S02 库位映射：新建、编辑、主映射切换与启停', async ({ page }) => {
  const api = await createApi(ACCOUNTS.admin);
  try {
    const optionsResponse = await api.rawGet(
      '/shipyard/zone-mapping-options?warehouse_id=1',
    );
    expect(optionsResponse.status, optionsResponse.text).toBe(200);
    const locations = optionsResponse.body?.locations || [];
    const firstLocation = locations[0];
    const secondLocation = locations.find(
      (location) => location.bin_id !== firstLocation?.bin_id,
    );
    expect(firstLocation, '需要一个可用库位').toBeTruthy();
    expect(secondLocation, '需要第二个可用库位用于主映射切换').toBeTruthy();

    await loginAs(page, 'admin');
    await page
      .getByRole('link', { name: '船号与区域配置', exact: true })
      .click();
    await expect(page).toHaveURL(/\/shipyard-settings$/);

    const section = sectionByHeading(page, '区域 / 船号定置');
    await expect(section).toBeVisible();
    await expect(section.locator('.shipyard-settings-form')).toHaveCount(0);

    const suffix = uniqueSuffix();
    const shipNo = `E89-S02-${suffix.toUpperCase()}`;

    // A: primary mapping on the first bin.
    await section
      .getByRole('button', { name: '新增定置', exact: true })
      .click();
    let modal = modalByTitle(page, '新增定置');
    await expect(modal).toBeVisible();
    let binSelect = wrappedField(modal, '库位');
    await expect(binSelect).toContainText(firstLocation.location_path);
    await expect(binSelect).toContainText(secondLocation.location_path);
    await binSelect.selectOption(String(firstLocation.bin_id));
    await wrappedField(modal, '船号').fill(shipNo);
    let primaryCheckbox = modal.getByRole('checkbox', {
      name: '作为主区域',
      exact: true,
    });
    await expect(primaryCheckbox).toBeChecked();
    await modal
      .getByRole('button', { name: '新增定置', exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '区域定置已创建',
    );
    const rowA = section
      .locator('tbody tr')
      .filter({ hasText: shipNo })
      .filter({ hasText: firstLocation.location_path })
      .first();
    await expect(rowA).toBeVisible();
    await expect(rowA.getByText('是', { exact: true })).toBeVisible();

    // B: non-primary mapping on the second bin.
    await section
      .getByRole('button', { name: '新增定置', exact: true })
      .click();
    modal = modalByTitle(page, '新增定置');
    await expect(modal).toBeVisible();
    binSelect = wrappedField(modal, '库位');
    await binSelect.selectOption(String(secondLocation.bin_id));
    await wrappedField(modal, '船号').fill(shipNo);
    primaryCheckbox = modal.getByRole('checkbox', {
      name: '作为主区域',
      exact: true,
    });
    await primaryCheckbox.uncheck();
    await modal
      .getByRole('button', { name: '新增定置', exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '区域定置已创建',
    );
    const rowB = section
      .locator('tbody tr')
      .filter({ hasText: shipNo })
      .filter({ hasText: secondLocation.location_path })
      .first();
    await expect(rowB).toBeVisible();
    await expect(rowB.getByText('否', { exact: true })).toBeVisible();

    const createdMappings = await mappingsFor(api, shipNo, false);
    const mappingA = createdMappings.find(
      (mapping) => mapping.bin_id === firstLocation.bin_id,
    );
    const mappingB = createdMappings.find(
      (mapping) => mapping.bin_id === secondLocation.bin_id,
    );
    expect(mappingA).toMatchObject({
      warehouse_id: 1,
      ship_no: shipNo,
      is_primary: true,
      status: 'ACTIVE',
    });
    expect(mappingB).toMatchObject({
      warehouse_id: 1,
      ship_no: shipNo,
      is_primary: false,
      status: 'ACTIVE',
    });

    // Switch the primary flag: first demote A, then promote B (the database
    // only allows one active primary window per ship).
    await rowA.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, '编辑定置');
    await expect(modal).toBeVisible();
    await expect(wrappedField(modal, '船号')).toHaveValue(shipNo);
    primaryCheckbox = modal.getByRole('checkbox', {
      name: '作为主区域',
      exact: true,
    });
    await expect(primaryCheckbox).toBeChecked();
    await primaryCheckbox.uncheck();
    await modal
      .getByRole('button', { name: '保存修改', exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '区域定置已更新',
    );
    await expect(rowA.getByText('否', { exact: true })).toBeVisible();

    await rowB.getByRole('button', { name: '编辑', exact: true }).click();
    modal = modalByTitle(page, '编辑定置');
    await expect(modal).toBeVisible();
    await expect(wrappedField(modal, '船号')).toHaveValue(shipNo);
    primaryCheckbox = modal.getByRole('checkbox', {
      name: '作为主区域',
      exact: true,
    });
    await expect(primaryCheckbox).not.toBeChecked();
    await primaryCheckbox.check();
    await modal
      .getByRole('button', { name: '保存修改', exact: true })
      .click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.shipyard-notice')).toContainText(
      '区域定置已更新',
    );
    await expect(rowB.getByText('是', { exact: true })).toBeVisible();

    const switchedMappings = await mappingsFor(api, shipNo, false);
    expect(
      switchedMappings.find((mapping) => mapping.mapping_id === mappingA.mapping_id)
        ?.is_primary,
    ).toBe(false);
    expect(
      switchedMappings.find((mapping) => mapping.mapping_id === mappingB.mapping_id)
        ?.is_primary,
    ).toBe(true);

    await rowA.getByRole('button', { name: '停用', exact: true }).click();
    await expect(page.locator('.shipyard-notice')).toContainText(
      '区域定置已停用',
    );
    await expect(rowA.locator('.shipyard-status')).toHaveText('停用');
    expect(
      (await mappingsFor(api, shipNo, true)).some(
        (mapping) => mapping.mapping_id === mappingA.mapping_id,
      ),
    ).toBe(false);
    expect(
      (await mappingsFor(api, shipNo, false)).find(
        (mapping) => mapping.mapping_id === mappingA.mapping_id,
      )?.status,
    ).toBe('INACTIVE');

    await rowA.getByRole('button', { name: '启用', exact: true }).click();
    await expect(page.locator('.shipyard-notice')).toContainText(
      '区域定置已启用',
    );
    await expect(rowA.locator('.shipyard-status')).toHaveText('生效');
    expect(
      (await mappingsFor(api, shipNo, true)).some(
        (mapping) => mapping.mapping_id === mappingA.mapping_id,
      ),
    ).toBe(true);
  } finally {
    await api.dispose();
  }
});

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

test('S06 主管：无基础数据/用户页且直接 URL 被拦截', async ({ page }) => {
  await loginAs(page, 'manager');
  await expect(
    page.getByRole('link', { name: '用户', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '基础数据', exact: true }),
  ).toHaveCount(0);

  // F92 R03: the manager has no readable tab under /data anymore, so the
  // direct route goes back to the default landing page instead of rendering
  // the warehouse-data shell.
  await page.goto('/data');
  // F123: the manager's default landing is the inventory board.
  await expect(page).toHaveURL(/\/shipyard-inventory$/);
  await expect(
    page.getByRole('heading', { name: '船厂库存看板', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.data-tabs')).toHaveCount(0);

  const directPaths = [
    { path: '/users', keyPattern: /users/ },
    { path: '/data/warehouses', keyPattern: /warehouses/ },
    { path: '/data/bins', keyPattern: /bins|zones/ },
    { path: '/data/zones', keyPattern: /zones/ },
  ];
  for (const { path, keyPattern } of directPaths) {
    await page.goto(path);
    await expect.poll(async () => {
      const pathname = new URL(page.url()).pathname;
      if (/\/shipyard-inventory$/.test(pathname)) return 'redirected';
      const forbidden = await page
        .getByRole('heading', { name: '权限错误', exact: true })
        .isVisible()
        .catch(() => false);
      if (forbidden) return 'forbidden';
      return 'pending';
    }, { timeout: 15000 }).not.toBe('pending');

    if (/\/shipyard-inventory$/.test(new URL(page.url()).pathname)) {
      await expect(
        page.getByRole('heading', { name: '船厂库存看板', exact: true }),
      ).toBeVisible();
    } else {
      const modal = modalByTitle(page, '权限错误');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText(keyPattern);
    }
    await expect(
      page.getByRole('link', { name: '用户', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: '基础数据', exact: true }),
    ).toHaveCount(0);
  }
});

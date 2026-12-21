import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  modalByTitle,
  sectionByHeading,
  tableRow,
  uniqueSuffix,
  wrappedField,
} from './settings-helpers.js';
import {
  INBOUND_HEADERS,
  XLSX_MIME,
  buildInboundXlsx,
  getManifestDetailByNo,
} from './inbound-helpers.js';

// F127: carry one freshly configured ship through the real settings modals and
// the real inbound upload/confirm flow. Configuration writes go through the
// SPA, never through createApi; the API is only used to pick a bin and to read
// the confirmed manifest back. run.ps1 restores the dev database afterwards.
const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/127',
);

async function bindingsFor(api, shipNo) {
  const query = new URLSearchParams({ ship_no: shipNo, active_only: 'true' });
  const result = await api.rawGet(`/shipyard/bindings?${query.toString()}`);
  expect(result.status, result.text).toBe(200);
  return result.body?.bindings || [];
}

async function mappingsFor(api, shipNo) {
  const query = new URLSearchParams({
    warehouse_id: '1',
    ship_no: shipNo,
    active_only: 'true',
  });
  const result = await api.rawGet(`/shipyard/zone-mappings?${query.toString()}`);
  expect(result.status, result.text).toBe(200);
  return result.body?.mappings || [];
}

test('F127 配置浮窗新增绑定与主定置后，上传入库清单并确认生成票货', async ({ page }) => {
  const api = await createApi('admin');
  try {
    const optionsResponse = await api.rawGet(
      '/shipyard/zone-mapping-options?warehouse_id=1',
    );
    expect(optionsResponse.status, optionsResponse.text).toBe(200);
    const bin = (optionsResponse.body?.locations || [])[0];
    expect(bin, '需要一个可用库位作为主区域').toBeTruthy();

    const suffix = uniqueSuffix();
    const shipNo = `F127-${suffix.toUpperCase()}`;
    const engineeringNo = `ENG-127-${suffix}`;
    const drawingNo = `DWG-127-${suffix}`;
    const manufacturer = `船厂-127-${suffix}`;
    const manifestNo = `IN-127-${suffix}`;
    const materialCode = `MAT-127-${suffix.toUpperCase()}`;
    const deliveryNo = `DN-127-${suffix}`;
    const purchaseOrderNo = `PO-127-${suffix}`;
    const modelSpec = `S-127-${suffix}`;

    await loginAs(page, 'admin');
    await page
      .getByRole('link', { name: '船号与区域配置', exact: true })
      .click();
    await expect(page).toHaveURL(/\/shipyard-settings$/);

    const bindingSection = sectionByHeading(
      page,
      '全局船号 / 工程号 / 制作图绑定',
    );
    await bindingSection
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
    const bindingRow = tableRow(bindingSection, shipNo);
    await expect(bindingRow).toBeVisible();
    await expect(bindingRow).toContainText(drawingNo);

    const mappingSection = sectionByHeading(page, '区域 / 船号定置');
    await mappingSection
      .getByRole('button', { name: '新增定置', exact: true })
      .click();
    modal = modalByTitle(page, '新增定置');
    await expect(modal).toBeVisible();
    const binSelect = wrappedField(modal, '库位');
    await expect(binSelect).toContainText(bin.location_path);
    await binSelect.selectOption(String(bin.bin_id));
    await wrappedField(modal, '船号').fill(shipNo);
    const primaryCheckbox = modal.getByRole('checkbox', {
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
    const mappingRow = tableRow(mappingSection, shipNo);
    await expect(mappingRow).toBeVisible();
    await expect(mappingRow).toContainText(bin.location_path);

    const activeBindings = await bindingsFor(api, shipNo);
    expect(activeBindings).toHaveLength(1);
    expect(activeBindings[0]).toMatchObject({
      ship_no: shipNo,
      engineering_no: engineeringNo,
      production_drawing_no: drawingNo,
      manufacturer_name: manufacturer,
      status: 'ACTIVE',
    });
    const activeMappings = await mappingsFor(api, shipNo);
    expect(activeMappings).toHaveLength(1);
    expect(activeMappings[0]).toMatchObject({
      warehouse_id: 1,
      bin_id: bin.bin_id,
      ship_no: shipNo,
      is_primary: true,
      status: 'ACTIVE',
    });

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, '127-settings-saved.png'),
      fullPage: true,
    });

    await page
      .getByRole('link', { name: '船厂入库导入', exact: true })
      .click();
    await expect(page).toHaveURL(/\/shipyard-inbound$/);
    await expect(
      page.getByRole('heading', { name: '入库清单导入', exact: true }),
    ).toBeVisible();

    const rows = [
      INBOUND_HEADERS,
      [
        1,
        shipNo,
        engineeringNo,
        materialCode,
        '舾装件',
        drawingNo,
        '制作图',
        3,
        deliveryNo,
        purchaseOrderNo,
        '件',
        modelSpec,
      ],
    ];
    await page.getByLabel('入库清单号（可选）').fill(manifestNo);
    await page.locator('#shipyard-inbound-file').setInputFiles({
      name: `f127-${suffix}.xlsx`,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx(rows),
    });
    await page
      .getByRole('button', { name: '识别入库清单', exact: true })
      .click();
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '已识别' }),
    ).toBeVisible();

    const preview = page
      .getByRole('heading', { name: '入库清单预览', exact: true })
      .locator('xpath=ancestor::section[1]');
    await expect(preview).toContainText(manifestNo);
    await expect(preview).toContainText('已解析');
    await expect(preview).toContainText(bin.location_path);
    await expect(preview.getByText('船号缺少区域配置', { exact: true }))
      .toHaveCount(0);
    await expect(preview.getByText('船号绑定不完整', { exact: true }))
      .toHaveCount(0);
    const confirmButton = preview.getByRole('button', {
      name: '确认导入',
      exact: true,
    });
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: `入库清单 ${manifestNo} 已确认导入。`,
      }),
    ).toBeVisible();
    await expect(preview).toContainText('已确认');

    const detail = await getManifestDetailByNo(api, manifestNo);
    expect(detail.manifest.status).toBe('CONFIRMED');
    expect(detail.tickets).toHaveLength(1);
    expect(detail.tickets[0]).toMatchObject({
      assigned_bin_id: bin.bin_id,
      location_path_snapshot: bin.location_path,
    });

    const tickets = page.locator('.shipyard-tickets');
    await expect(tickets).toBeVisible();
    await expect(tickets.locator('tbody tr')).toHaveCount(1);
    await expect(tickets).toContainText(detail.tickets[0].ticket_no);
    await expect(tickets).toContainText(bin.location_path);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, '127-inbound-confirmed.png'),
      fullPage: true,
    });
  } finally {
    await api.dispose();
  }
});

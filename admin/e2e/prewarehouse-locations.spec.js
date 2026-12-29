import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import { loginAs } from './fixtures.js';
import {
  XLSX_MIME,
  buildInboundXlsx,
  uniqueTag,
} from './prewarehouse-fixtures.js';

// F223 regression update: retain the real in-stock page regression on the
// current B163/B207/B214 contract (PALLET + DRAWING objects, object x spec
// buckets, receipts/current-location split, 17-column CSV) instead of the
// retired drawing/manual group snapshot payload.
test('F156 在库适配（当前对象×规格读模型）：PALLET/DRAWING 登记、筛选、详情与 17 列导出', async ({ page }) => {
  const api = await createApi('manager');
  try {
    const tag = uniqueTag('f156l').toUpperCase();
    const note = `DN-156L-${tag}`;
    const ship = `H-156L-${tag}`;
    const pallet = `P-156L-${tag}`;
    const drawing = `D-156L-${tag}`;
    const specA = `规格A-${tag}`;
    const specB = `规格B-${tag}`;
    const locA = `LOC-156L-A-${tag}`;
    const locB = `LOC-156L-B-${tag}`;
    const fileName = `F156在库来源-${tag}.xlsx`;
    const headers = [
      '工程号（船号）', '托盘号', '托盘描述', '图号', '物资名称', '单位',
      '重量(kg)', '到货数量', '送货单号', 'PO号', 'PO行号', '改单号',
      '供应商', '收货日期', '存放位置', '备注',
    ];
    const rows = [
      headers,
      [ship, pallet, specA, `D-SRC-A-${tag}`, `在库物资甲-${tag}`, '件', 5, 5, note, `PO-A-${tag}`, '1', `CO-A-${tag}`, `供应商-${tag}`, '2026-12-29', `EXCEL-${tag}`, 'A'],
      [ship, '/', specB, drawing, `在库物资乙-${tag}`, '件', 4, 4, note, `PO-B-${tag}`, '2', `CO-B-${tag}`, `供应商-${tag}`, '2026-12-29', `EXCEL-${tag}`, 'B'],
    ];
    const uploaded = await api.rawUpload('/shipyard/prewarehouse/imports', {
      warehouse_id: '1',
      file: { name: fileName, mimeType: XLSX_MIME, buffer: buildInboundXlsx(rows, '在库当前契约') },
    });
    expect(uploaded.status, uploaded.text).toBe(201);
    const importId = uploaded.body.import_id;
    const open = await api.rawPost('/shipyard/prewarehouse/drawing-counting/sessions', {
      warehouse_id: 1,
      delivery_note_no: note,
    }, `开单 ${note}`);
    expect(open.status, open.text).toBe(201);
    const sessionId = open.body.session.session_id;
    const registeredPallet = await api.rawPost(
      `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/registrations`,
      {
        entry_mode: 'PALLET',
        ship_no: ship,
        pallet_no: pallet,
        reported_quantity: '5',
        allocations: [{
          target_kind: 'PALLET',
          pallet_no: pallet,
          material_spec: specA,
          actual_quantity: '5',
          actual_storage_location: locA,
        }],
      },
      '登记 PALLET',
    );
    expect(registeredPallet.status, registeredPallet.text).toBe(201);
    const registeredDrawing = await api.rawPost(
      `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/registrations`,
      {
        entry_mode: 'DRAWING',
        ship_no: ship,
        drawing_no: drawing,
        reported_quantity: '4',
        allocations: [{
          target_kind: 'DRAWING',
          material_spec: specB,
          actual_quantity: '4',
          actual_storage_location: locB,
        }],
      },
      '登记 DRAWING',
    );
    expect(registeredDrawing.status, registeredDrawing.text).toBe(201);
    const closed = await api.rawPost(`/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/close`, {}, '关闭会话');
    expect(closed.status, closed.text).toBe(200);
    expect(closed.body.session.status).toBe('CLOSED');

    const stock = await api.rawGet(`/shipyard/prewarehouse/in-stock-objects?warehouse_id=1&limit=200&offset=0&import_id=${encodeURIComponent(importId)}`);
    expect(stock.status, stock.text).toBe(200);
    expect(stock.body.objects).toHaveLength(2);
    const palletObject = stock.body.objects.find((item) => item.object_type === 'PALLET' && item.pallet_no === pallet);
    const drawingObject = stock.body.objects.find((item) => item.object_type === 'DRAWING' && item.drawing_no === drawing);
    expect(palletObject, 'PALLET 对象应按当前读模型在库').toBeTruthy();
    expect(drawingObject, 'DRAWING 对象应按当前读模型在库').toBeTruthy();
    expect(palletObject.actual_storage_locations).toEqual([locA]);
    expect(drawingObject.actual_storage_locations).toEqual([locB]);
    expect(palletObject.specifications.find((item) => item.material_spec === specA)).toMatchObject({
      actual_quantity: '5.0000', remaining_quantity: '5.0000', stock_status: 'IN_STOCK',
    });
    expect(drawingObject.specifications.find((item) => item.material_spec === specB)).toMatchObject({
      actual_quantity: '4.0000', remaining_quantity: '4.0000', stock_status: 'IN_STOCK',
    });

    await loginAs(page, 'manager');
    await page.getByRole('link', { name: '在库状态', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/locations$/);
    const root = page.getByTestId('prewarehouse-locations-page');
    await expect(root.getByRole('heading', { name: '在库状态', exact: true })).toBeVisible();
    await page.locator('#prewarehouse-instock-keyword').fill(tag);
    await page.locator('#prewarehouse-instock-keyword').press('Enter');
    const tableRows = page.locator('.prewarehouse-instock-list .data-table tbody tr');
    const rowPallet = tableRows.filter({ hasText: pallet });
    const rowDrawing = tableRows.filter({ hasText: drawing });
    await expect(rowPallet).toHaveCount(1, { timeout: 15_000 });
    await expect(rowDrawing).toHaveCount(1);
    await expect(rowPallet).toContainText(locA);
    await expect(rowDrawing).toContainText(locB);
    await expect(page.locator('.prewarehouse-instock-list .data-table thead th')).toHaveText([
      '对象类型', '工程号（船号）', '对象标识', '当前实际库位',
      '规格（数量 / 摘要）', '物资摘要', '来源行数', '实收数量合计',
      '已出数量合计', '剩余数量合计', '剩余/实收', '库存状态',
      '送货单号', '实收人 / 时间',
    ]);

    // 库位卡片真实筛选：仅保留 locA 的 PALLET 对象。
    await page.locator('[data-testid="prewarehouse-location-card"]').filter({ hasText: locA }).click();
    await expect(rowPallet).toHaveCount(1, { timeout: 15_000 });
    await expect(rowDrawing).toHaveCount(0);

    await rowPallet.getByRole('button', { name: '查看详情', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('prewarehouse-instock-receipt')).toContainText(locA);
    await expect(dialog.getByTestId('prewarehouse-instock-receipt')).toContainText(note);
    await expect(dialog.getByTestId('prewarehouse-instock-specification')).toContainText(specA);
    await expect(dialog.getByTestId('prewarehouse-instock-source-row').first()).toBeVisible();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: '清除全部筛选', exact: true }).click();

    // F215 在库导出：UTF-8 BOM、固定 17 列、当前库位与原 receipt 库位同列可核对。
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30_000 }),
      page.getByTestId('prewarehouse-instock-export').click(),
    ]);
    const filePath = await download.path();
    const { readFileSync } = await import('node:fs');
    const buffer = readFileSync(filePath);
    expect([...buffer.subarray(0, 3)]).toEqual([0xEF, 0xBB, 0xBF]);
    const lines = buffer.subarray(3).toString('utf8').split(/\r?\n/).filter(Boolean);
    expect(lines[0]).toBe('仓库ID,对象ID,对象类型,船号,托盘号,图号,物资名称,物资规格,实收数量,已出数量,撤回数量,剩余数量,库存状态,当前库位,原始实收库位,送货单号,导入ID');
    expect(lines[0].split(',')).toHaveLength(17);
    const palletLine = lines.find((line) => line.includes(`,${pallet},`));
    const drawingLine = lines.find((line) => line.includes(`,${drawing},`));
    expect(palletLine, '导出应含 PALLET 对象').toBeTruthy();
    expect(drawingLine, '导出应含 DRAWING 对象').toBeTruthy();
    expect(palletLine).toContain(specA);
    expect(palletLine).toContain(locA);
    expect(palletLine).toContain(note);
    expect(palletLine).toContain(importId);
    expect(drawingLine).toContain(specB);
    expect(drawingLine).toContain(locB);
  } finally {
    await api.dispose();
  }
});

import { test, expect } from '@playwright/test';
import { createApi } from './api.js';
import { loginAs } from './fixtures.js';
import {
  XLSX_MIME,
  buildInboundXlsx,
  uniqueTag,
} from './prewarehouse-fixtures.js';

// F223 regression update: the counting page moved from drawing/manual groups
// to object x specification buckets (B163+), and opening happens through the
// current public API while this admin page is read-only. This keeps the
// retained pre-warehouse regression on the current contract without
// reintroducing the retired group fields.
test('F156 图号组清点（当前对象规格桶）：真实导入、API 开单/登记、进度对账与只读详情', async ({ page }) => {
  const api = await createApi('manager');
  try {
    const tag = uniqueTag('f156c').toUpperCase();
    const note = `DN-156C-${tag}`;
    const ship = `H-156C-${tag}`;
    const pallet1 = `P-156C-1-${tag}`;
    const pallet2 = `P-156C-2-${tag}`;
    const spec1 = `规格甲-${tag}`;
    const spec2 = `规格乙-${tag}`;
    const loc1 = `LOC-156C-1-${tag}`;
    const fileName = `F156图号组清点-${tag}.xlsx`;
    const headers = [
      '工程号（船号）', '托盘号', '托盘描述', '图号', '物资名称', '单位',
      '重量(kg)', '到货数量', '送货单号', 'PO号', 'PO行号', '改单号',
      '供应商', '收货日期', '存放位置', '备注',
    ];
    const rows = [
      headers,
      [ship, pallet1, spec1, `D-A-${tag}`, `物资甲-${tag}`, '件', 5, 5, note, `PO-A-${tag}`, '1', `CO-A-${tag}`, `供应商-${tag}`, '2026-12-29', `EXCEL-${tag}`, 'A'],
      [ship, pallet2, spec2, `D-B-${tag}`, `物资乙-${tag}`, '件', 3, 3, note, `PO-B-${tag}`, '2', `CO-B-${tag}`, `供应商-${tag}`, '2026-12-29', `EXCEL-${tag}`, 'B'],
    ];
    const uploaded = await api.rawUpload('/shipyard/prewarehouse/imports', {
      warehouse_id: '1',
      file: {
        name: fileName,
        mimeType: XLSX_MIME,
        buffer: buildInboundXlsx(rows, '图号组清点数据'),
      },
    });
    expect(uploaded.status, uploaded.text).toBe(201);
    expect(uploaded.body.reason ?? 'created').toBe('created');

    const open = await api.rawPost('/shipyard/prewarehouse/drawing-counting/sessions', {
      warehouse_id: 1,
      delivery_note_no: note,
    }, `开单 ${note}`);
    expect(open.status, open.text).toBe(201);
    expect(open.body.session.status).toBe('OPEN');
    expect(open.body.session.bucket_total).toBe(2);
    expect(open.body.session.bucket_registered).toBe(0);
    expect(Array.isArray(open.body.targets)).toBe(true);
    const target1 = open.body.targets.find((item) => item.pallet_no === pallet1);
    expect(target1, '导入的 PALLET 目标应出现在当前 targets 读模型').toBeTruthy();
    const sessionId = open.body.session.session_id;

    const registered = await api.rawPost(
      `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/registrations`,
      {
        entry_mode: 'PALLET',
        ship_no: ship,
        pallet_no: pallet1,
        reported_quantity: '5',
        allocations: [{
          target_kind: 'PALLET',
          pallet_no: pallet1,
          material_spec: spec1,
          actual_quantity: '5',
          actual_storage_location: loc1,
        }],
      },
      '登记 PALLET 对象规格桶',
    );
    expect(registered.status, registered.text).toBe(201);
    const detail = await api.rawGet(`/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}`);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.session.bucket_registered).toBe(1);
    expect(detail.body.session.bucket_unregistered).toBe(1);
    expect(detail.body.session.bucket_total).toBe(2);
    const registeredBucket = detail.body.targets
      .flatMap((item) => item.buckets || item.specifications || [])
      .find((bucket) => bucket.registered === true);
    expect(registeredBucket || detail.body.registrations.length === 1).toBeTruthy();

    await loginAs(page, 'manager');
    await page.getByRole('link', { name: '前置仓清点', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting$/);
    const root = page.getByTestId('prewarehouse-counting-page');
    await expect(root.getByRole('heading', { name: '前置仓清点', exact: true })).toBeVisible();
    const rowsLocator = root.locator('.prewarehouse-counting-progress-list .data-table tbody tr');
    const row = rowsLocator.filter({ hasText: note });
    await expect(row).toHaveCount(1, { timeout: 15_000 });
    await expect(row.locator('td').nth(0)).toContainText(note);
    await expect(row.locator('td').nth(1)).toContainText(ship);
    await expect(row.locator('td').nth(2)).toContainText('登记中');
    await expect(row.locator('td').nth(3)).toHaveText('1 / 1 / 2');
    await expect(row.locator('td').nth(4)).toHaveText('2');
    await expect(root.locator('.prewarehouse-counting-progress-list .data-table thead th')).toHaveText([
      '送货单号', '船号', '状态', '对象规格（已登记 / 未登记 / 共）', '物资行数', '操作',
    ]);

    await row.getByRole('button', { name: '查看详情', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: `送货单清点详情 · ${note}` })).toBeVisible();
    await expect(dialog.getByTestId('prewarehouse-counting-unregistered-targets'))
      .toContainText('待登记对象规格（1 个桶）');
    await expect(dialog.getByTestId('prewarehouse-counting-registered-targets'))
      .toContainText('已登记对象规格（1 个桶）');
    await expect(dialog.getByTestId('prewarehouse-counting-registered-events'))
      .toContainText('已登记事件（1）');
    await expect(dialog.getByTestId('prewarehouse-counting-unregistered-targets')).toContainText(pallet2);
    await expect(dialog.getByTestId('prewarehouse-counting-registered-targets')).toContainText(pallet1);
    await expect(dialog.getByTestId('prewarehouse-counting-session-detail')).toContainText(loc1);
    // This admin view is still read-only: no registration/close/edit buttons.
    await expect(dialog.getByRole('button', {
      name: /登记|结束|保存|提交|编辑|删除|移库/,
    })).toHaveCount(0);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const closed = await api.rawPost(`/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/close`, {}, '关闭会话');
    expect(closed.status, closed.text).toBe(200);
    expect(closed.body.session.status).toBe('CLOSED');
    await expect(row.locator('td').nth(2)).toContainText('已清点完毕', { timeout: 15_000 });
  } finally {
    await api.dispose();
  }
});

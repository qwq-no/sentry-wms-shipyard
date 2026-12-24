import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  XLSX_MIME,
  buildInboundXlsx,
  uniqueTag,
} from './inbound-helpers.js';

// F141 (F135/F136 regression): import a synthetic delivery-detail workbook
// through the real admin modal, then verify the arrival list and its detail
// show only receivable/received quantities. run.ps1 restores the dev database.
const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/141',
);

function groupRow(page, palletNo) {
  return page.locator('.data-table tbody tr').filter({ hasText: palletNo });
}

async function layoutMetrics(page, rootSelector) {
  return page.evaluate((selector) => {
    const doc = document.documentElement;
    const content = document.querySelector('.content');
    const root = document.querySelector(selector);
    const modalBody = root?.classList.contains('modal')
      ? root.querySelector('.modal-body')
      : null;
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docClientWidth: doc.clientWidth,
      docScrollWidth: doc.scrollWidth,
      contentClientWidth: content?.clientWidth ?? null,
      contentScrollWidth: content?.scrollWidth ?? null,
      rootClientWidth: root?.clientWidth ?? null,
      rootScrollWidth: root?.scrollWidth ?? null,
      modalBodyClientWidth: modalBody?.clientWidth ?? null,
      modalBodyScrollWidth: modalBody?.scrollWidth ?? null,
      horizontalOverflow: Boolean(
        doc.scrollWidth > doc.clientWidth + 1
        || (content && content.scrollWidth > content.clientWidth + 1)
        || (root && root.scrollWidth > root.clientWidth + 1)
        || (modalBody && modalBody.scrollWidth > modalBody.clientWidth + 1),
      ),
    };
  }, rootSelector);
}

test('F141 前置仓到货只显示应收与实收，交货明细导入与托盘组详情回归通过', async ({ page }) => {
  const api = await createApi('manager');
  try {
    const tag = uniqueTag('p136');
    const shipNo = `H-${tag.toUpperCase()}`;
    const palletNo = `P-${tag.toUpperCase()}`;
    const firstDrawingNo = `D-P136-A-${tag}`;
    const secondDrawingNo = `D-P136-B-${tag}`;
    const skippedDrawingNo = `D-P136-SKIP-${tag}`;
    const firstName = `前置仓物资甲-${tag}`;
    const secondName = `前置仓物资乙-${tag}`;
    const skippedName = `无托盘物资-${tag}`;
    const fileName = `前置仓交货明细-${tag}.xlsx`;
    const rows = [
      ['工程号（船号）', '托盘号', '图号', '物资名称', '单位', '到货数量', '存放位置'],
      [shipNo, palletNo, firstDrawingNo, firstName, '件', 4, 'EXCEL-ORIGIN'],
      [shipNo, palletNo, secondDrawingNo, secondName, '件', 6, 'EXCEL-ORIGIN'],
      [shipNo, '/', skippedDrawingNo, skippedName, '件', 2, 'EXCEL-ORIGIN-C'],
    ];

    await loginAs(page, 'manager');
    await page
      .getByRole('link', { name: '前置仓到货', exact: true })
      .click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await expect(
      page.getByRole('heading', { name: '前置仓到货', exact: true }),
    ).toBeVisible();
    await expect(page.locator('.data-table thead th')).toHaveText([
      '工程号（船号）',
      '托盘号',
      '实际库位',
      '物资条数',
      '应收 / 实收合计',
      '操作',
    ]);

    await page
      .getByRole('button', { name: '导入交货明细', exact: true })
      .click();
    const importDialog = page.getByRole('dialog');
    await expect(importDialog).toBeVisible();
    await expect(
      importDialog.getByRole('heading', { name: '导入交货明细', exact: true }),
    ).toBeVisible();
    await importDialog.locator('#prewarehouse-import-file').setInputFiles({
      name: fileName,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx(rows, '交货明细'),
    });
    await expect(importDialog.getByTestId('prewarehouse-import-file-name'))
      .toHaveText(fileName);
    await importDialog.getByRole('button', { name: '导入', exact: true }).click();

    await expect(importDialog).toHaveCount(0);
    const notice = page.getByTestId('prewarehouse-import-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(
      '导入完成：1 个托盘组、2 条物资，跳过无托盘行 1 条。',
    );
    await expect(notice).toContainText('以下无托盘业务行未写入（1 条）：');
    await expect(notice).toContainText('第 4 行');
    await expect(notice).toContainText(shipNo);
    await expect(notice).toContainText(skippedDrawingNo);
    await expect(notice).toContainText(skippedName);
    await expect(notice).toContainText('应收数量 2');
    await expect(notice).toContainText('原因 无托盘号');
    await expect(notice).not.toContainText('清单数量');
    await expect(notice).not.toContainText('差异');
    await expect(notice).not.toContainText('库存');

    const row = groupRow(page, palletNo);
    await expect(row).toBeVisible();
    await expect(row).toContainText(shipNo);
    await expect(row).toContainText('未实收');
    await expect(row).toContainText('应收 10');
    await expect(row).toContainText('实收 —');
    await expect(row).not.toContainText('差异');
    await expect(row).not.toContainText('库存');
    await expect(row).not.toContainText('累计出库');
    await expect(row).not.toContainText('EXCEL-ORIGIN');
    await expect(page.locator('.data-table')).not.toContainText('差异');
    await expect(page.locator('.data-table')).not.toContainText('库存');
    await expect(page.locator('.data-table')).not.toContainText('累计出库');

    const groupsResponse = await api.rawGet(
      '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=200&offset=0',
    );
    expect(groupsResponse.status, groupsResponse.text).toBe(200);
    const apiGroup = (groupsResponse.body?.pallet_groups || [])
      .find((group) => group.pallet_no === palletNo);
    expect(apiGroup, '导入后应能通过 API 回读托盘组').toBeTruthy();
    expect(apiGroup).toMatchObject({
      ship_no: shipNo,
      pallet_no: palletNo,
      item_count: 2,
      actual_quantity_total: null,
      inventory_quantity_total: null,
      difference_quantity_total: null,
      actual_storage_location: null,
      storage_location: 'EXCEL-ORIGIN',
    });
    expect(Number(apiGroup.listed_quantity_total)).toBe(10);

    const detailResponse = await api.rawGet(
      `/shipyard/prewarehouse/pallet-groups/${apiGroup.group_id}`,
    );
    expect(detailResponse.status, detailResponse.text).toBe(200);
    expect(detailResponse.body?.receipt).toBeNull();
    expect(detailResponse.body?.items).toHaveLength(2);
    expect(detailResponse.body?.pallet_group?.source_import?.file_name).toBe(fileName);
    expect(detailResponse.body?.pallet_group?.source_import?.sheet_name).toBe('交货明细');
    expect(detailResponse.body?.items.map((item) => item.item_name)).toEqual([
      firstName,
      secondName,
    ]);

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const measurements = [];
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await page.evaluate(() => {
        const content = document.querySelector('.content');
        if (content) content.scrollTop = 0;
        window.scrollTo(0, 0);
      });
      const listMetrics = await layoutMetrics(page, '.data-table-wrapper');
      expect(listMetrics.horizontalOverflow, `list ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `141-arrivals-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, list: listMetrics });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await row.getByRole('button', { name: '查看详情', exact: true }).click();
    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(
      detailDialog.getByRole('heading', { name: '前置仓托盘组详情', exact: true }),
    ).toBeVisible();
    await expect(detailDialog).toContainText(shipNo);
    await expect(detailDialog).toContainText(palletNo);
    await expect(detailDialog).toContainText('应收数量合计');
    await expect(detailDialog).toContainText('实收数量合计');
    await expect(detailDialog).not.toContainText('差异数量合计');
    await expect(detailDialog).not.toContainText('库存数量合计');
    await expect(detailDialog).not.toContainText('累计出库');
    await expect(detailDialog.getByTestId('prewarehouse-not-received'))
      .toHaveText('未实收');
    const itemsTable = detailDialog.getByTestId('prewarehouse-items-table');
    await expect(itemsTable).toBeVisible();
    await expect(itemsTable.locator('tbody tr')).toHaveCount(2);
    await expect(itemsTable.locator('thead th')).toHaveText([
      '图号',
      '物资名称',
      '单位',
      '应收数量',
      '实收数量',
    ]);
    const firstItem = itemsTable.locator('tbody tr').filter({ hasText: firstDrawingNo });
    await expect(firstItem.locator('td')).toHaveText([
      firstDrawingNo,
      firstName,
      '件',
      '4',
      '—',
    ]);
    const secondItem = itemsTable.locator('tbody tr').filter({ hasText: secondDrawingNo });
    await expect(secondItem.locator('td')).toHaveText([
      secondDrawingNo,
      secondName,
      '件',
      '6',
      '—',
    ]);
    await expect(detailDialog).not.toContainText(fileName);
    await expect(detailDialog).not.toContainText('交货明细');
    await expect(detailDialog).not.toContainText('来源行号');
    await expect(detailDialog).not.toContainText('只读来源');

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const detailMetrics = await layoutMetrics(page, '.modal');
      expect(detailMetrics.horizontalOverflow, `detail ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `141-detail-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, detail: detailMetrics });
    }
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '141-layout-metrics.json'),
      `${JSON.stringify({ source: 'prewarehouse-inventory.spec.js', measurements }, null, 2)}\n`,
    );

    await detailDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detailDialog).toHaveCount(0);
    await expect(groupRow(page, palletNo)).toBeVisible();
  } finally {
    await api.dispose();
  }
});

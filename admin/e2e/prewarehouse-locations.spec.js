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

// F137/F141 regression: create two received pallet groups through the public
// API/UI, then use the location overview cards to enter the filtered arrival
// list and open the existing detail modal.
const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/141',
);

async function layoutMetrics(page, rootSelector) {
  return page.evaluate((selector) => {
    const doc = document.documentElement;
    const content = document.querySelector('.content');
    const root = document.querySelector(selector);
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docClientWidth: doc.clientWidth,
      docScrollWidth: doc.scrollWidth,
      contentClientWidth: content?.clientWidth ?? null,
      contentScrollWidth: content?.scrollWidth ?? null,
      rootClientWidth: root?.clientWidth ?? null,
      rootScrollWidth: root?.scrollWidth ?? null,
      horizontalOverflow: Boolean(
        doc.scrollWidth > doc.clientWidth + 1
        || (content && content.scrollWidth > content.clientWidth + 1)
        || (root && root.scrollWidth > root.clientWidth + 1),
      ),
    };
  }, rootSelector);
}

function receiptPayload(detail, location) {
  return {
    actual_storage_location: location,
    items: detail.items.map((item) => ({
      item_id: item.item_id,
      actual_quantity: item.listed_quantity,
    })),
  };
}

test('F141 库位总览联动到货页：两列卡片可点，URL 筛选并刷新后仍可看详情', async ({ page }) => {
  const api = await createApi('manager');
  try {
    const tag = uniqueTag('l137');
    const upperTag = tag.toUpperCase();
    const shipNo = `H-137-${upperTag}`;
    const palletA = `P-137-${upperTag}-A`;
    const palletB = `P-137-${upperTag}-B`;
    const drawingA1 = `D-137-${upperTag}-A1`;
    const drawingA2 = `D-137-${upperTag}-A2`;
    const drawingB1 = `D-137-${upperTag}-B1`;
    const locationA = `A-137-${tag} / 东区`;
    const locationB = `B-137-${tag} / 西区`;
    const fileName = `F137库位总览-${tag}.xlsx`;
    const rows = [
      ['工程号（船号）', '托盘号', '图号', '物资名称', '单位', '到货数量', '存放位置'],
      [shipNo, palletA, drawingA1, `库位物资甲-${tag}`, '件', 4, 'EXCEL-137'],
      [shipNo, palletA, drawingA2, `库位物资乙-${tag}`, '件', 6, 'EXCEL-137'],
      [shipNo, palletB, drawingB1, `库位物资丙-${tag}`, '件', 3, 'EXCEL-137'],
    ];

    await loginAs(page, 'manager');
    await page.getByRole('link', { name: '前置仓到货', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await page.getByRole('button', { name: '导入交货明细', exact: true }).click();
    const importDialog = page.getByRole('dialog');
    await importDialog.locator('#prewarehouse-import-file').setInputFiles({
      name: fileName,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx(rows, '交货明细'),
    });
    await importDialog.getByRole('button', { name: '导入', exact: true }).click();
    await expect(importDialog).toHaveCount(0);
    await expect(page.getByTestId('prewarehouse-import-notice')).toContainText(
      '导入完成：2 个托盘组、3 条物资，跳过无托盘行 0 条。',
    );

    const groupsResponse = await api.rawGet(
      '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=200&offset=0',
    );
    expect(groupsResponse.status, groupsResponse.text).toBe(200);
    const groups = groupsResponse.body?.pallet_groups || [];
    const groupA = groups.find((group) => group.pallet_no === palletA);
    const groupB = groups.find((group) => group.pallet_no === palletB);
    expect(groupA, '导入后应能回读托盘组 A').toBeTruthy();
    expect(groupB, '导入后应能回读托盘组 B').toBeTruthy();

    const detailA = await api.rawGet(
      `/shipyard/prewarehouse/pallet-groups/${groupA.group_id}`,
    );
    const detailB = await api.rawGet(
      `/shipyard/prewarehouse/pallet-groups/${groupB.group_id}`,
    );
    expect(detailA.status, detailA.text).toBe(200);
    expect(detailB.status, detailB.text).toBe(200);
    expect(detailA.body?.items).toHaveLength(2);
    expect(detailB.body?.items).toHaveLength(1);

    const receiptA = await api.rawPost(
      `/shipyard/prewarehouse/pallet-groups/${groupA.group_id}/receipts`,
      receiptPayload(detailA.body, locationA),
    );
    const receiptB = await api.rawPost(
      `/shipyard/prewarehouse/pallet-groups/${groupB.group_id}/receipts`,
      receiptPayload(detailB.body, locationB),
    );
    expect(receiptA.status, receiptA.text).toBe(201);
    expect(receiptB.status, receiptB.text).toBe(201);
    expect(receiptA.body?.pallet_group?.actual_storage_location).toBe(locationA);
    expect(receiptB.body?.pallet_group?.actual_storage_location).toBe(locationB);

    const summaryResponse = await api.rawGet(
      '/shipyard/prewarehouse/storage-locations?warehouse_id=1',
    );
    expect(summaryResponse.status, summaryResponse.text).toBe(200);
    const locationSummaryA = (summaryResponse.body?.storage_locations || [])
      .find((row) => row.actual_storage_location === locationA);
    const locationSummaryB = (summaryResponse.body?.storage_locations || [])
      .find((row) => row.actual_storage_location === locationB);
    expect(locationSummaryA).toMatchObject({
      actual_storage_location: locationA,
      pallet_count: 1,
      item_count: 2,
    });
    expect(locationSummaryB).toMatchObject({
      actual_storage_location: locationB,
      pallet_count: 1,
      item_count: 1,
    });

    await page.getByRole('link', { name: '库位总览', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/locations$/);
    await expect(
      page.getByRole('heading', { name: '库位总览', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: '库位总览', exact: true }),
    ).toHaveClass(/active/);
    await expect(
      page.getByRole('link', { name: '前置仓到货', exact: true }),
    ).not.toHaveClass(/active/);

    const locationCards = page.getByTestId('prewarehouse-location-card');
    const cardA = locationCards.filter({ hasText: locationA });
    const cardB = locationCards.filter({ hasText: locationB });
    await expect(cardA).toBeVisible();
    await expect(cardB).toBeVisible();
    await expect(cardA).toContainText('1 托 · 2 条物资');
    await expect(cardA).toContainText('有货');
    await expect(cardB).toContainText('1 托 · 1 条物资');
    await expect(cardA).not.toContainText('容量');
    await expect(cardA).not.toContainText('%');
    await expect(page.getByText(
      '仅展示已实收托盘所在的实际库位；点击卡片查看该库位的托盘。',
    )).toBeVisible();

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const measurements = [];
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.prewarehouse-locations-page');
      expect(layout.horizontalOverflow, `locations ${size.label}`).toBe(false);
      const cardRects = await locationCards.evaluateAll((cards) => cards.map((card) => {
        const rect = card.getBoundingClientRect();
        return {
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          width: Math.round(rect.width),
        };
      }));
      const twoColumns = cardRects.length >= 2
        && Math.abs(cardRects[0].top - cardRects[1].top) <= 2
        && cardRects[1].left > cardRects[0].left;
      expect(twoColumns, `locations two columns ${size.label}`).toBe(true);
      measurements.push({
        viewport: size.label,
        locations: layout,
        cardRects,
        twoColumns,
      });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `141-locations-${size.label}.png`),
      });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await cardA.click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\?actual_storage_location=/);
    const filteredUrl = new URL(page.url());
    expect(filteredUrl.pathname).toBe('/shipyard-prewarehouse');
    expect(filteredUrl.search).toBe(
      `?${new URLSearchParams({ actual_storage_location: locationA }).toString()}`,
    );
    await expect(page.getByRole('heading', { name: '前置仓到货', exact: true }))
      .toBeVisible();
    await expect(page.locator('#prewarehouse-actual-location-filter'))
      .toHaveValue(locationA);
    const filteredRow = page.locator('.data-table tbody tr').filter({ hasText: palletA });
    await expect(filteredRow).toBeVisible();
    await expect(page.locator('.data-table tbody tr')).toHaveCount(1);
    await expect(filteredRow).toContainText(locationA);
    await expect(page.locator('.data-table tbody tr').filter({ hasText: palletB }))
      .toHaveCount(0);

    const inventoryLayout = await layoutMetrics(page, '.data-table-wrapper');
    expect(inventoryLayout.horizontalOverflow, 'filtered inventory 1440x900').toBe(false);
    measurements.push({
      viewport: '1440x900',
      filteredInventory: inventoryLayout,
    });

    const filteredPath = page.url();
    await page.reload();
    await expect(page).toHaveURL(filteredPath);
    await expect(
      page.locator('.data-table tbody tr').filter({ hasText: palletA }),
    ).toBeVisible();
    await expect(page.locator('#prewarehouse-actual-location-filter'))
      .toHaveValue(locationA);

    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '141-locations-metrics.json'),
      `${JSON.stringify({
        source: 'prewarehouse-locations.spec.js',
        measurements,
      }, null, 2)}\n`,
    );

    await page.locator('.data-table tbody tr').filter({ hasText: palletA }).click();
    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(
      detailDialog.getByRole('heading', { name: '前置仓托盘组详情', exact: true }),
    ).toBeVisible();
    await expect(detailDialog).toContainText(locationA);
    await expect(detailDialog).toContainText(drawingA1);
    await expect(detailDialog).toContainText(drawingA2);
  } finally {
    await api.dispose();
  }
});

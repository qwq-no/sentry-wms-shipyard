import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  XLSX_MIME,
  buildInboundXlsx,
  uniqueTag,
} from './inbound-helpers.js';

// F144: import receipt-backed stock through the real APIs, turn one receipt
// into the legacy NULL-location bucket, then exercise the read-only admin page.
// tools/e2e_ui/run.ps1 backs up sentry before this test and restores it after.
test.setTimeout(120_000);

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/144',
);
const OBJECTS_PATH = '/shipyard/prewarehouse/in-stock-objects';
const LOCATIONS_PATH = '/shipyard/prewarehouse/in-stock-locations';

function uuidLike(value) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error(`Refusing to interpolate a non-UUID group id: ${value}`);
  }
  return value;
}

function makeLegacyNullLocation(groupId) {
  const id = uuidLike(groupId);
  const sql = `UPDATE shipyard_prewarehouse_receipts SET actual_storage_location = NULL WHERE group_id = '${id}'`;
  const output = execFileSync('docker', [
    'exec', 'sentry-db', 'psql', '-U', 'sentry', '-d', 'sentry',
    '-v', 'ON_ERROR_STOP=1', '-Atc', sql,
  ], { encoding: 'utf8' });
  if (!output.includes('UPDATE 1')) {
    throw new Error(`Could not create the NULL-location fixture: ${output.slice(0, 200)}`);
  }
}

function displayQuantity(value) {
  const text = String(value ?? '').trim();
  if (!text.includes('.')) return text;
  return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function decimalUnits(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error(`Not a non-negative decimal: ${text}`);
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > 4) throw new Error(`Expected at most 4 decimal places: ${text}`);
  return BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
}

function sumDecimal(values) {
  return values.reduce((sum, value) => sum + decimalUnits(value), 0n);
}

async function getInStockPageData(api, pageUrl) {
  const current = new URL(pageUrl);
  const objectParams = new URLSearchParams({
    warehouse_id: '1',
    limit: '50',
    offset: '0',
  });
  for (const key of [
    'q', 'actual_storage_location', 'location_missing',
    'delivery_note_no', 'import_id', 'has_pallet',
  ]) {
    for (const value of current.searchParams.getAll(key)) objectParams.append(key, value);
  }
  const objects = await api.rawGet(`${OBJECTS_PATH}?${objectParams.toString()}`);
  expect(objects.status, objects.text).toBe(200);
  return objects.body;
}

async function scrollContentTo(page, selector) {
  await page.evaluate((targetSelector) => {
    const content = document.querySelector('.content');
    const target = document.querySelector(targetSelector);
    if (!content || !target) return;
    const offset = target.getBoundingClientRect().top
      - content.getBoundingClientRect().top + content.scrollTop - 10;
    content.scrollTop = Math.max(0, offset);
  }, selector);
  await page.waitForTimeout(100);
}

async function layoutMetrics(page, rootSelector) {
  return page.evaluate((selector) => {
    const doc = document.documentElement;
    const content = document.querySelector('.content');
    const root = document.querySelector(selector);
    const modalBody = root?.classList.contains('modal')
      ? root.querySelector('.modal-body')
      : null;
    const tableWrap = root?.querySelector('.shipyard-table-wrap');
    const cards = [...document.querySelectorAll('[data-testid="prewarehouse-location-card"]')]
      .map((card) => {
        const rect = card.getBoundingClientRect();
        return {
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          bottom: Math.round(rect.bottom),
        };
      });
    const listSection = document.querySelector('.prewarehouse-instock-list');
    const listRect = listSection?.getBoundingClientRect();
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
      tableWrapClientWidth: tableWrap?.clientWidth ?? null,
      tableWrapScrollWidth: tableWrap?.scrollWidth ?? null,
      horizontalOverflow: Boolean(
        doc.scrollWidth > doc.clientWidth + 1
        || (content && content.scrollWidth > content.clientWidth + 1)
        || (root && root.scrollWidth > root.clientWidth + 1)
        || (modalBody && modalBody.scrollWidth > modalBody.clientWidth + 1)
        || (tableWrap && tableWrap.scrollWidth > tableWrap.clientWidth + 1),
      ),
      cards,
      listTop: listRect ? Math.round(listRect.top) : null,
      listVisibleInViewport: Boolean(listRect && listRect.top < window.innerHeight - 60),
    };
  }, rootSelector);
}

test('F144 在库状态：库位卡多选、筛选、实收详情、NULL 库位与卡片列表对账', async ({ page }) => {
  const api = await createApi('manager');
  try {
    const tag = uniqueTag('l144');
    const upperTag = tag.toUpperCase();
    const shipNo = `H-144-${upperTag}`;
    const palletA = `P-144-${upperTag}-A`;
    const palletB = `P-144-${upperTag}-B`;
    const palletC = `P-144-${upperTag}-C`;
    const drawingA1 = `D-144-${upperTag}-A1`;
    const drawingA2 = `D-144-${upperTag}-A2`;
    const drawingB1 = `D-144-${upperTag}-B1`;
    const drawingC1 = `D-144-${upperTag}-C1`;
    const drawingC2 = `D-144-${upperTag}-C2`;
    const nameA1 = `物资甲-${tag}`;
    const nameA2 = `物资甲二-${tag}`;
    const nameB1 = `物资乙-${tag}`;
    const nameC1 = `物资丙-${tag}`;
    const nameC2 = `物资丙零-${tag}`;
    const noteA1 = `DN-144-${upperTag}-A1`;
    const noteB1 = `DN-144-${upperTag}-B1`;
    const noteC1 = `DN-144-${upperTag}-C1`;
    const locationA = `A-144-${tag} / 东区`;
    const locationB = `B-144-${tag} / 西区`;
    const sourceLocation = `EXCEL-ORIGIN-${tag}`;
    const fileName = `F144在库状态-${tag}.xlsx`;
    const headers = [
      '工程号（船号）', '托盘号', '图号', '物资名称', '单位', '到货数量',
      '存放位置', '送货单号', 'PO号', 'PO行号', '改单号', '供应商',
      '收货日期', '备注',
    ];
    const rows = [
      headers,
      [shipNo, palletA, drawingA1, nameA1, '件', 4.5, sourceLocation,
        noteA1, `PO-A1-${upperTag}`, '10', `CO-A1-${upperTag}`, '供应商甲', '2026-12-23', '备注甲'],
      [shipNo, palletA, drawingA2, nameA2, '套', 5.5, sourceLocation,
        `DN-144-${upperTag}-A2`, `PO-A2-${upperTag}`, '20', `CO-A2-${upperTag}`, '供应商甲', '2026-12-22', '备注甲二'],
      [shipNo, palletB, drawingB1, nameB1, '张', 2.25, sourceLocation,
        noteB1, `PO-B1-${upperTag}`, '30', `CO-B1-${upperTag}`, '供应商乙', '2026-12-21', ''],
      [shipNo, palletC, drawingC1, nameC1, '盒', 3.125, sourceLocation,
        noteC1, `PO-C1-${upperTag}`, '40', `CO-C1-${upperTag}`, '供应商丙', '2026-12-20', '备注丙'],
      [shipNo, palletC, drawingC2, nameC2, '盒', 2, sourceLocation,
        `DN-144-${upperTag}-C2`, `PO-C2-${upperTag}`, '50', '', '供应商丙', '2026-12-20', '零实收'],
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
      '导入完成：3 个托盘组、5 条物资；0 个同名货池、0 条待实收行。',
    );
    await expect(page.getByTestId('prewarehouse-pools-link')).toHaveCount(0);

    const groupsResponse = await api.rawGet(
      '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=200&offset=0',
    );
    expect(groupsResponse.status, groupsResponse.text).toBe(200);
    const groups = groupsResponse.body?.pallet_groups || [];
    const groupA = groups.find((group) => group.pallet_no === palletA);
    const groupB = groups.find((group) => group.pallet_no === palletB);
    const groupC = groups.find((group) => group.pallet_no === palletC);
    expect(groupA, '导入后应能回读托盘组 A').toBeTruthy();
    expect(groupB, '导入后应能回读托盘组 B').toBeTruthy();
    expect(groupC, '导入后应能回读托盘组 C').toBeTruthy();

    const detailA = await api.rawGet(`/shipyard/prewarehouse/pallet-groups/${groupA.group_id}`);
    const detailB = await api.rawGet(`/shipyard/prewarehouse/pallet-groups/${groupB.group_id}`);
    const detailC = await api.rawGet(`/shipyard/prewarehouse/pallet-groups/${groupC.group_id}`);
    expect(detailA.status, detailA.text).toBe(200);
    expect(detailB.status, detailB.text).toBe(200);
    expect(detailC.status, detailC.text).toBe(200);
    expect(detailA.body?.items).toHaveLength(2);
    expect(detailB.body?.items).toHaveLength(1);
    expect(detailC.body?.items).toHaveLength(2);

    function receiptPayload(detail, location, actualByDrawing) {
      return {
        actual_storage_location: location,
        note: `F144 实收 ${tag}`,
        items: detail.items.map((item) => ({
          item_id: item.item_id,
          actual_quantity: actualByDrawing[item.drawing_no],
        })),
      };
    }

    const receiptA = await api.rawPost(
      `/shipyard/prewarehouse/pallet-groups/${groupA.group_id}/receipts`,
      receiptPayload(detailA.body, locationA, {
        [drawingA1]: '4.5',
        [drawingA2]: '5.5',
      }),
    );
    const receiptB = await api.rawPost(
      `/shipyard/prewarehouse/pallet-groups/${groupB.group_id}/receipts`,
      receiptPayload(detailB.body, locationB, { [drawingB1]: '2.25' }),
    );
    const receiptC = await api.rawPost(
      `/shipyard/prewarehouse/pallet-groups/${groupC.group_id}/receipts`,
      receiptPayload(detailC.body, `TEMP-144-${tag}`, {
        [drawingC1]: '3.125',
        [drawingC2]: '0',
      }),
    );
    expect(receiptA.status, receiptA.text).toBe(201);
    expect(receiptB.status, receiptB.text).toBe(201);
    expect(receiptC.status, receiptC.text).toBe(201);
    // Receipts reject a null location through the public API. Reproduce the
    // legacy NULL bucket as a fixture, exactly as B143's read-model tests do.
    makeLegacyNullLocation(groupC.group_id);

    const unfilteredObjectsResponse = await api.rawGet(`${OBJECTS_PATH}?warehouse_id=1&limit=200&offset=0`);
    const unfilteredLocationsResponse = await api.rawGet(`${LOCATIONS_PATH}?warehouse_id=1`);
    expect(unfilteredObjectsResponse.status, unfilteredObjectsResponse.text).toBe(200);
    expect(unfilteredLocationsResponse.status, unfilteredLocationsResponse.text).toBe(200);
    const unfilteredObjects = unfilteredObjectsResponse.body?.objects || [];
    const unfilteredLocations = unfilteredLocationsResponse.body?.locations || [];
    expect(unfilteredObjectsResponse.body?.total).toBe(3);
    expect(unfilteredObjects.map((object) => object.pallet_no).sort())
      .toEqual([palletA, palletB, palletC].sort());

    const objectA = unfilteredObjects.find((object) => object.pallet_no === palletA);
    const objectB = unfilteredObjects.find((object) => object.pallet_no === palletB);
    const objectC = unfilteredObjects.find((object) => object.pallet_no === palletC);
    expect(objectA).toMatchObject({
      actual_storage_location: locationA,
      item_count: 2,
      actual_quantity_total: '10.0000',
    });
    expect(objectA.item_names.sort()).toEqual([nameA1, nameA2].sort());
    expect(objectB).toMatchObject({
      actual_storage_location: locationB,
      item_count: 1,
      actual_quantity_total: '2.2500',
    });
    expect(objectC).toMatchObject({
      actual_storage_location: null,
      item_count: 1,
      actual_quantity_total: '3.1250',
    });
    expect(objectC.item_names).toEqual([nameC1]);
    expect(unfilteredLocations.map((bucket) => bucket.actual_storage_location))
      .toEqual([locationA, locationB, null]);

    const bucketObjectTotal = unfilteredLocations
      .reduce((sum, bucket) => sum + Number(bucket.object_count), 0);
    const objectItemTotal = unfilteredObjects
      .reduce((sum, object) => sum + Number(object.item_count), 0);
    const bucketItemTotal = unfilteredLocations
      .reduce((sum, bucket) => sum + Number(bucket.item_count), 0);
    expect(bucketObjectTotal).toBe(unfilteredObjectsResponse.body.total);
    expect(objectItemTotal).toBe(bucketItemTotal);
    expect(sumDecimal(unfilteredObjects.map((object) => object.actual_quantity_total)))
      .toBe(sumDecimal(unfilteredLocations.map((bucket) => bucket.actual_quantity_total)));
    for (const bucket of unfilteredLocations) {
      const bucketObjects = unfilteredObjects.filter((object) => (
        object.actual_storage_location === bucket.actual_storage_location
      ));
      expect(bucketObjects).toHaveLength(bucket.object_count);
      expect(bucketObjects.reduce((sum, object) => sum + Number(object.item_count), 0))
        .toBe(bucket.item_count);
      expect(sumDecimal(bucketObjects.map((object) => object.actual_quantity_total)))
        .toBe(decimalUnits(bucket.actual_quantity_total));
    }

    const observedReadRequests = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/shipyard/prewarehouse/')) {
        observedReadRequests.push({ method: request.method(), path: url.pathname });
      }
    });

    await page.getByRole('link', { name: '在库状态', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/locations$/);
    await expect(page.getByRole('heading', { name: '在库状态', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '在库状态', exact: true })).toHaveClass(/active/);
    const pageRoot = page.getByTestId('prewarehouse-locations-page');
    await expect(pageRoot.getByRole('heading', { name: '库位情况' })).toBeVisible();
    await expect(pageRoot.getByRole('heading', { name: '在库对象' })).toBeVisible();
    await expect(pageRoot.getByTestId('prewarehouse-location-card')).toHaveCount(3);
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    await expect(pageRoot).toContainText('第 1 / 1 页（共 3 条）');

    const pageText = await pageRoot.textContent();
    expect(pageText).not.toMatch(/应收|差异|库存数量|库存合计|累计出库/);
    await expect(pageRoot).not.toContainText(sourceLocation);
    expect((await pageRoot.getByRole('button', { name: /编辑|出库|移库/ }).count())).toBe(0);

    const locationCards = pageRoot.getByTestId('prewarehouse-location-card');
    for (const bucket of unfilteredLocations) {
      const label = bucket.actual_storage_location ?? '未记录库位';
      const card = locationCards.filter({ hasText: label });
      await expect(card).toHaveCount(1);
      await expect(card).toContainText(`${bucket.object_count} 个对象 · ${bucket.item_count} 条物资`);
      await expect(card).toContainText(
        `实收数量合计 ${displayQuantity(bucket.actual_quantity_total)}`,
      );
      await expect(card).toHaveAttribute('aria-pressed', 'false');
    }
    const cardA = locationCards.filter({ hasText: locationA });
    const cardB = locationCards.filter({ hasText: locationB });
    const cardNull = locationCards.filter({ hasText: '未记录库位' });
    await expect(cardA).toContainText('有货');
    await expect(cardNull).toContainText('有货');

    const rowA = pageRoot.locator('.data-table tbody tr').filter({ hasText: palletA });
    const rowB = pageRoot.locator('.data-table tbody tr').filter({ hasText: palletB });
    const rowC = pageRoot.locator('.data-table tbody tr').filter({ hasText: palletC });
    await expect(rowA).toContainText(shipNo);
    await expect(rowA).toContainText(locationA);
    await expect(rowA).toContainText(nameA1);
    await expect(rowA).toContainText(nameA2);
    await expect(rowA).toContainText('10');
    await expect(rowB).toContainText(locationB);
    await expect(rowB).toContainText('2.25');
    await expect(rowC).toContainText('未记录库位');
    await expect(rowC).toContainText('3.125');
    await expect(rowC).not.toContainText(sourceLocation);

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const measurements = [];
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await scrollContentTo(page, '.prewarehouse-instock-locations-section');
      const layout = await layoutMetrics(page, '.prewarehouse-instock-page');
      expect(layout.horizontalOverflow, `list ${size.label}`).toBe(false);
      expect(layout.listVisibleInViewport, `list visible ${size.label}`).toBe(true);
      expect(layout.cards).toHaveLength(3);
      const firstRowTop = layout.cards[0].top;
      const twoColumns = layout.cards
        .filter((card) => Math.abs(card.top - firstRowTop) <= 2).length >= 2;
      expect(twoColumns, `two-column cards ${size.label}`).toBe(true);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `144-locations-list-${size.label}.png`),
      });
      measurements.push({
        viewport: size.label,
        surface: 'locations-and-list',
        layout,
        twoColumns,
      });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await rowA.getByRole('button', { name: '查看详情', exact: true }).click();
    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(
      detailDialog.getByRole('heading', { name: '在库对象详情', exact: true }),
    ).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: '对象定位' })).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: '实收信息' })).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: '来源信息' })).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: '物资明细' })).toBeVisible();
    await expect(detailDialog).toContainText(shipNo);
    await expect(detailDialog).toContainText(palletA);
    await expect(detailDialog).toContainText(locationA);
    await expect(detailDialog).toContainText(fileName);
    await expect(detailDialog).toContainText('交货明细');
    await expect(detailDialog).toContainText('实收数量合计');
    for (const forbidden of ['应收', '差异', '库存数量', '累计出库']) {
      await expect(detailDialog).not.toContainText(forbidden);
    }
    await expect(detailDialog.getByRole('button', { name: /编辑|出库|移库/ })).toHaveCount(0);

    const itemsTable = detailDialog.getByTestId('prewarehouse-instock-items-table');
    await expect(itemsTable.locator('thead th')).toHaveText([
      '图号', '物资名称', '单位', '实收数量', '送货单号', 'PO号 / PO行号',
      '改单号', '供应商', '收货日期', '备注',
    ]);
    await expect(itemsTable.locator('tbody tr')).toHaveCount(2);
    const firstItem = itemsTable.locator('tbody tr').filter({ hasText: drawingA1 });
    await expect(firstItem.locator('td')).toHaveText([
      drawingA1,
      nameA1,
      '件',
      '4.5',
      noteA1,
      `PO-A1-${upperTag} / 10`,
      `CO-A1-${upperTag}`,
      '供应商甲',
      '2026-12-23',
      '备注甲',
    ]);
    const secondItem = itemsTable.locator('tbody tr').filter({ hasText: drawingA2 });
    await expect(secondItem.locator('td')).toHaveText([
      drawingA2,
      nameA2,
      '套',
      '5.5',
      `DN-144-${upperTag}-A2`,
      `PO-A2-${upperTag} / 20`,
      `CO-A2-${upperTag}`,
      '供应商甲',
      '2026-12-22',
      '备注甲二',
    ]);

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await detailDialog.locator('.modal-body').evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.waitForTimeout(100);
      const detailMetrics = await layoutMetrics(page, '.modal');
      expect(detailMetrics.horizontalOverflow, `detail ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `144-detail-${size.label}.png`),
      });
      measurements.push({
        viewport: size.label,
        surface: 'detail',
        layout: detailMetrics,
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await detailDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detailDialog).toHaveCount(0);

    // Card selection is a multi-select URL state. B keeps the non-location
    // filters, so clicking cards does not remove or refetch the three buckets.
    await cardA.click();
    let currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.getAll('actual_storage_location')).toEqual([locationA]);
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(1);
    await expect(rowA).toBeVisible();
    await expect(rowB).toHaveCount(0);
    await expect(cardA).toHaveAttribute('aria-pressed', 'true');
    await expect(cardA).toContainText('已选');
    await expect(locationCards).toHaveCount(3);
    let filtered = await getInStockPageData(api, page.url());
    expect(filtered.total).toBe(1);
    expect(filtered.objects.map((object) => object.pallet_no)).toEqual([palletA]);

    await cardB.click();
    currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.getAll('actual_storage_location'))
      .toEqual([locationA, locationB]);
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(2);
    await expect(rowA).toBeVisible();
    await expect(rowB).toBeVisible();
    await expect(rowC).toHaveCount(0);
    await expect(cardA).toHaveAttribute('aria-pressed', 'true');
    await expect(cardB).toHaveAttribute('aria-pressed', 'true');
    filtered = await getInStockPageData(api, page.url());
    const selectedObjectCount = unfilteredLocations
      .filter((bucket) => [locationA, locationB].includes(bucket.actual_storage_location))
      .reduce((sum, bucket) => sum + Number(bucket.object_count), 0);
    expect(filtered.total).toBe(selectedObjectCount);
    expect(filtered.total).toBe(2);

    await cardNull.click();
    currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.get('location_missing')).toBe('true');
    expect(currentUrl.searchParams.getAll('actual_storage_location'))
      .toEqual([locationA, locationB]);
    expect(currentUrl.search).not.toContain('actual_storage_location=null');
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    await expect(cardNull).toHaveAttribute('aria-pressed', 'true');
    await expect(cardNull).toContainText('已选');
    await expect(rowC).toContainText('未记录库位');
    filtered = await getInStockPageData(api, page.url());
    const withMissingCount = unfilteredLocations
      .filter((bucket) => (
        [locationA, locationB].includes(bucket.actual_storage_location)
        || bucket.actual_storage_location === null
      ))
      .reduce((sum, bucket) => sum + Number(bucket.object_count), 0);
    expect(filtered.total).toBe(withMissingCount);

    const persistedUrl = page.url();
    await page.reload();
    await expect(page.getByRole('heading', { name: '在库状态', exact: true })).toBeVisible();
    await expect(page).toHaveURL(persistedUrl);
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    await expect(cardA).toHaveAttribute('aria-pressed', 'true');
    await expect(cardB).toHaveAttribute('aria-pressed', 'true');
    await expect(cardNull).toHaveAttribute('aria-pressed', 'true');
    await expect(pageRoot.getByRole('button', { name: /移除实际库位/ })).toHaveCount(0);

    await cardB.click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(2);
    await expect(rowA).toBeVisible();
    await expect(rowC).toBeVisible();
    await expect(rowB).toHaveCount(0);
    await pageRoot.getByRole('button', { name: '清除全部筛选', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/locations$/);
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    await expect(cardA).toHaveAttribute('aria-pressed', 'false');

    const keyword = page.getByLabel('关键词', { exact: true });
    await keyword.fill(`  ${nameA1}  `);
    await pageRoot.getByRole('button', { name: '筛选', exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(1);
    await expect(rowA).toBeVisible();
    await expect(rowB).toHaveCount(0);
    currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.get('q')).toBe(nameA1);
    expect(currentUrl.searchParams.has('offset')).toBe(false);
    await pageRoot.getByRole('button', { name: '清除全部筛选', exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);

    const deliveryNoteInput = page.getByLabel('精确送货单号', { exact: true });
    await deliveryNoteInput.fill(`  ${noteA1}  `);
    await pageRoot.getByRole('button', { name: '添加送货单', exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(1);
    await expect(rowA).toBeVisible();
    await expect(pageRoot.getByRole('button', { name: `移除送货单 ${noteA1}` })).toBeVisible();
    await expect(deliveryNoteInput).toHaveValue('');
    currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.getAll('delivery_note_no')).toEqual([noteA1]);
    await pageRoot.getByRole('button', { name: `移除送货单 ${noteA1}`, exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);

    const importOption = pageRoot.getByTestId('prewarehouse-import-option')
      .filter({ hasText: fileName });
    await expect(importOption).toHaveCount(1);
    await importOption.click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    await expect(importOption).toHaveAttribute('aria-pressed', 'true');
    currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.getAll('import_id')).toEqual([objectA.import_id]);
    await pageRoot.getByRole('button', { name: '清除全部筛选', exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);

    const hasPallet = page.locator('#prewarehouse-instock-has-pallet');
    await hasPallet.selectOption('false');
    await expect(pageRoot.getByTestId('prewarehouse-instock-no-match')).toBeVisible();
    await expect(pageRoot.getByTestId('prewarehouse-instock-no-match'))
      .toContainText('没有符合条件的在库对象。');
    await expect(pageRoot.getByTestId('prewarehouse-location-summary-empty'))
      .toContainText('当前筛选下没有库位情况。');
    currentUrl = new URL(page.url());
    expect(currentUrl.searchParams.get('has_pallet')).toBe('false');
    expect(currentUrl.searchParams.has('offset')).toBe(false);
    await pageRoot.getByTestId('prewarehouse-instock-no-match')
      .getByRole('button', { name: '清除全部筛选', exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    const hasPalletTrueResponse = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === `/api${OBJECTS_PATH}`
        && url.searchParams.get('has_pallet') === 'true'
        && url.searchParams.get('limit') === '50';
    });
    await hasPallet.selectOption('true');
    await hasPalletTrueResponse;
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);
    expect(new URL(page.url()).searchParams.get('has_pallet')).toBe('true');
    await pageRoot.getByRole('button', { name: '清除全部筛选', exact: true }).click();
    await expect(pageRoot.locator('.data-table tbody tr')).toHaveCount(3);

    expect(observedReadRequests.every((request) => request.method === 'GET')).toBe(true);
    const observedPaths = [...new Set(observedReadRequests.map((request) => request.path))];
    expect(observedPaths.some((pathName) => pathName.includes('/storage-locations'))).toBe(false);
    expect(observedPaths.some((pathName) => /\/pallet-groups(?:\/[^/]+)?$/.test(pathName))).toBe(false);
    expect(observedPaths).toContain('/api/shipyard/prewarehouse/in-stock-objects');
    expect(observedPaths).toContain('/api/shipyard/prewarehouse/in-stock-locations');
    expect(observedPaths.some((pathName) => (
      pathName.startsWith('/api/shipyard/prewarehouse/in-stock-objects/')
    ))).toBe(true);

    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '144-layout-metrics.json'),
      `${JSON.stringify({
        source: 'prewarehouse-locations.spec.js',
        measurements,
        reconciliation: {
          apiTotal: unfilteredObjectsResponse.body.total,
          bucketObjectTotal,
          bucketItemTotal,
          objectItemTotal,
          bucketQuantityTotal: unfilteredLocations
            .reduce((sum, bucket) => sum + decimalUnits(bucket.actual_quantity_total), 0n)
            .toString(),
          objectQuantityTotal: sumDecimal(
            unfilteredObjects.map((object) => object.actual_quantity_total),
          ).toString(),
          selectedLocationTotal: 2,
          selectedLocationWithMissingTotal: 3,
        },
        readPaths: observedPaths,
      }, null, 2)}\n`,
    );
  } finally {
    await api.dispose();
  }
});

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

// F147: import one mixed workbook through the real admin modal. Pallet-less
// rows become same-name pools, while the pallet row stays on the arrivals page.
// The pending pools must not appear in B143's in-stock/has_pallet=false view.
// tools/e2e_ui/run.ps1 backs up sentry before this test and restores it after.
test.setTimeout(120_000);

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/147',
);
const POOLS_PATH = '/shipyard/prewarehouse/pools';
const IN_STOCK_PATH = '/shipyard/prewarehouse/in-stock-objects';

function displayQuantity(value) {
  if (value === null || value === undefined || value === '') return '—';
  const text = String(value).trim();
  if (!text.includes('.')) return text;
  return text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function textOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function purchaseOrderText(line) {
  const poNo = textOrDash(line.po_no);
  const poLine = textOrDash(line.po_line_no);
  if (poNo === '—' && poLine === '—') return '—';
  return `${poNo} / ${poLine}`;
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

function expectedLineCells(line) {
  return [
    String(line.source_row_no),
    textOrDash(line.drawing_no),
    textOrDash(line.item_name),
    textOrDash(line.unit),
    displayQuantity(line.weight_kg),
    displayQuantity(line.listed_quantity),
    textOrDash(line.delivery_note_no),
    purchaseOrderText(line),
    textOrDash(line.change_order_no),
    textOrDash(line.supplier),
    textOrDash(line.receipt_date),
    textOrDash(line.storage_location),
    textOrDash(line.remark),
  ];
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
    const isModal = Boolean(root?.classList.contains('modal'));
    const modalBody = isModal ? root.querySelector('.modal-body') : null;
    const tableWrap = isModal
      ? root.querySelector('.shipyard-table-wrap')
      : root?.querySelector('.data-table-wrapper');
    const listSection = document.querySelector('.prewarehouse-pool-list');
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
      listTop: listRect ? Math.round(listRect.top) : null,
      listVisibleInViewport: Boolean(listRect && listRect.top < window.innerHeight - 60),
    };
  }, rootSelector);
}

test('F147 待实收同名货池：真实 UI 导入、筛选分页入口、完整来源详情、API 对账与不在在库结果', async ({ page }) => {
  const api = await createApi('manager');
  try {
    const tag = uniqueTag('p147');
    const upperTag = tag.toUpperCase();
    const shipNo = `H-147-${upperTag}`;
    const palletNo = `P-147-${upperTag}`;
    const palletDrawing = `D-147-${upperTag}-P`;
    const palletName = `托盘物资-${tag}`;
    const drawingA1 = `D-147-${upperTag}-A1`;
    const drawingA2 = `D-147-${upperTag}-A2`;
    const drawingB1 = `D-147-${upperTag}-B1`;
    const drawingC1 = `D-147-${upperTag}-C1`;
    const nameA = `钢管同名-${tag}`;
    const nameB = `法兰同名-${tag}`;
    const nameC = `空规格物资-${tag}`;
    const specA = `规格甲-${tag}`;
    const specB = `规格乙-${tag}`;
    const noteA1 = `DN-147-${upperTag}-A1`;
    const noteB1 = `DN-147-${upperTag}-B1`;
    const noteC1 = `DN-147-${upperTag}-C1`;
    const poA1 = `PO-147-${upperTag}-A1`;
    const poB1 = `PO-147-${upperTag}-B1`;
    const poC1 = `PO-147-${upperTag}-C1`;
    const coA1 = `CO-147-${upperTag}-A1`;
    const coB1 = `CO-147-${upperTag}-B1`;
    const coC1 = `CO-147-${upperTag}-C1`;
    const supplierA = `供应商甲-${tag}`;
    const supplierB = `供应商乙-${tag}`;
    const supplierC = `供应商丙-${tag}`;
    const sourceA1 = `来源-A1-${tag}`;
    const sourceA2 = `来源-A2-${tag}`;
    const sourceB1 = `来源-B1-${tag}`;
    const sourceC1 = `来源-C1-${tag}`;
    const remarkA1 = `备注甲一-${tag}`;
    const remarkB1 = `备注乙一-${tag}`;
    const remarkC1 = `备注丙一-${tag}`;
    const fileName = `F147待实收同名货池-${tag}.xlsx`;
    const headers = [
      '工程号（船号）', '托盘号', '托盘描述', '图号', '物资名称', '单位', '重量(kg)',
      '到货数量', '送货单号', 'PO号', 'PO行号', '改单号', '供应商', '收货日期',
      '存放位置', '备注',
    ];
    const rows = [
      headers,
      [
        shipNo, palletNo, `托盘规格-${tag}`, palletDrawing, palletName, '件', 10, 9,
        `DN-147-${upperTag}-P`, `PO-147-${upperTag}-P`, '1', `CO-147-${upperTag}-P`,
        supplierA, '2026-12-24', `来源-P-${tag}`, `备注托盘-${tag}`,
      ],
      [
        shipNo, '/', `  ${specA}  `, drawingA1, nameA, '件', 12.5, 2.5,
        noteA1, poA1, '10', coA1, supplierA, '2026-12-23', sourceA1, remarkA1,
      ],
      [
        shipNo, '／', ` ${specA} `, drawingA2, nameA, '件', '', 3.25,
        '', '', '', '', '', '', sourceA2, '',
      ],
      [
        shipNo, '/', specB, drawingB1, nameB, '套', 4.25, 4.125,
        noteB1, poB1, '20', coB1, supplierB, '2026-12-22', sourceB1, remarkB1,
      ],
      [
        shipNo, '／', '', drawingC1, nameC, '盒', 1.5, 1,
        noteC1, poC1, '30', coC1, supplierC, '2026-12-21', sourceC1, remarkC1,
      ],
    ];

    await loginAs(page, 'manager');
    await page
      .getByRole('link', { name: '前置仓到货', exact: true })
      .click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await page
      .getByRole('button', { name: '导入交货明细', exact: true })
      .click();
    const importDialog = page.getByRole('dialog');
    await importDialog.locator('#prewarehouse-import-file').setInputFiles({
      name: fileName,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx(rows, '交货明细'),
    });
    await importDialog.getByRole('button', { name: '导入', exact: true }).click();
    await expect(importDialog).toHaveCount(0);

    const notice = page.getByTestId('prewarehouse-import-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(
      '导入完成：1 个托盘组、1 条物资；3 个同名货池、4 条待实收行。',
    );
    await expect(notice).not.toContainText('跳过无托盘');
    await expect(notice).not.toContainText('未写入');
    await expect(notice.getByTestId('prewarehouse-pools-link')).toHaveCount(0);
    await expect(notice).not.toContainText('查看待实收同名货池');
    const palletRow = page.locator('.data-table tbody tr').filter({ hasText: palletNo });
    await expect(palletRow).toBeVisible();
    await expect(palletRow).toContainText('未实收');
    await expect(palletRow).toContainText('应收 9');

    const poolListQuery = new URLSearchParams({
      warehouse_id: '1',
      limit: '50',
      offset: '0',
      q: shipNo,
    });
    const poolsResponse = await api.rawGet(`${POOLS_PATH}?${poolListQuery.toString()}`);
    expect(poolsResponse.status, poolsResponse.text).toBe(200);
    const pools = poolsResponse.body?.pools || [];
    expect(pools).toHaveLength(3);
    expect(poolsResponse.body.total).toBe(3);
    const poolBySpec = new Map(pools.map((pool) => [pool.specification, pool]));
    const poolA = poolBySpec.get(specA);
    const poolB = poolBySpec.get(specB);
    const poolC = poolBySpec.get('');
    expect(poolA, '应存在带前后空格规格 trim 后的同名货池').toBeTruthy();
    expect(poolB, '应存在规格乙的同名货池').toBeTruthy();
    expect(poolC, '空规格应单独成池').toBeTruthy();
    expect(poolA).toMatchObject({
      ship_no: shipNo,
      item_name: nameA,
      line_count: 2,
      import_count: 1,
      listed_quantity_total: '5.7500',
    });
    expect(poolB).toMatchObject({
      ship_no: shipNo,
      item_name: nameB,
      line_count: 1,
      import_count: 1,
      listed_quantity_total: '4.1250',
    });
    expect(poolC).toMatchObject({
      ship_no: shipNo,
      item_name: nameC,
      line_count: 1,
      import_count: 1,
      listed_quantity_total: '1.0000',
    });

    const detailBodies = {};
    for (const pool of pools) {
      const response = await api.rawGet(
        `${POOLS_PATH}/${encodeURIComponent(pool.pool_id)}`,
      );
      expect(response.status, response.text).toBe(200);
      detailBodies[pool.pool_id] = response.body;
      expect(response.body.pool).toMatchObject(pool);
      expect(response.body.lines).toHaveLength(pool.line_count);
      expect(response.body.lines.map((line) => line.pool_id))
        .toEqual(Array(pool.line_count).fill(pool.pool_id));
      expect(response.body.lines.map((line) => line.source_row_no))
        .toEqual([...response.body.lines.map((line) => line.source_row_no)].sort((a, b) => a - b));
      expect(sumDecimal(response.body.lines.map((line) => line.listed_quantity)))
        .toBe(decimalUnits(pool.listed_quantity_total));
      for (const item of [pool, ...response.body.lines]) {
        for (const key of Object.keys(item)) {
          expect(key).not.toMatch(/^(actual|inventory|outbound|difference)/);
        }
      }
    }
    const detailA = detailBodies[poolA.pool_id];
    const detailB = detailBodies[poolB.pool_id];
    expect(detailA.lines).toHaveLength(2);
    expect(detailA.lines[0]).toMatchObject({
      source_row_no: 3,
      drawing_no: drawingA1,
      item_name: nameA,
      weight_kg: '12.5000',
      listed_quantity: '2.5000',
      delivery_note_no: noteA1,
      po_no: poA1,
      po_line_no: '10',
      change_order_no: coA1,
      supplier: supplierA,
      receipt_date: '2026-12-23',
      storage_location: sourceA1,
      remark: remarkA1,
    });
    expect(detailA.lines[0].raw_data['托盘号']).toBe('/');
    expect(detailA.lines[1]).toMatchObject({
      source_row_no: 4,
      drawing_no: drawingA2,
      item_name: nameA,
      weight_kg: null,
      listed_quantity: '3.2500',
      delivery_note_no: null,
      po_no: null,
      po_line_no: null,
      change_order_no: null,
      supplier: null,
      receipt_date: null,
      storage_location: sourceA2,
      remark: null,
    });

    const observedReadRequests = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/shipyard/prewarehouse/')) {
        observedReadRequests.push({ method: request.method(), path: url.pathname });
      }
    });

    await page.goto('/shipyard-prewarehouse/pools');
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/pools$/);
    const pageRoot = page.getByTestId('prewarehouse-pools-page');
    await expect(pageRoot).toBeVisible();
    await expect(pageRoot.getByRole('heading', {
      name: '待实收同名货池',
      exact: true,
    })).toBeVisible();
    await expect(page.getByRole('link', {
      name: '待实收同名货池',
      exact: true,
    })).toHaveCount(0);
    await expect(pageRoot.getByTestId('prewarehouse-pool-disclaimer')).toHaveText(
      '这些是已导入、尚未实收的货池，不是当前在库。',
    );

    const keyword = pageRoot.getByLabel('关键词');
    const queryButton = pageRoot.getByRole('button', { name: '查询', exact: true });
    const listRows = pageRoot.locator('.prewarehouse-pool-list .data-table tbody tr');
    const dataHeaders = pageRoot.locator('.prewarehouse-pool-list .data-table thead th');
    await keyword.fill(`  ${shipNo}  `);
    await queryButton.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(shipNo);
    await expect(listRows).toHaveCount(3);
    await expect(dataHeaders).toHaveText([
      '工程号（船号）',
      '物资名称',
      '物资规格（托盘描述）',
      '来源行数',
      '来源清单数',
      '应收数量合计',
    ]);
    await expect.poll(() => new URL(page.url()).searchParams.has('offset')).toBe(false);

    const rowA = listRows.filter({ hasText: nameA });
    const rowB = listRows.filter({ hasText: nameB });
    const rowC = listRows.filter({ hasText: nameC });
    await expect(rowA).toHaveCount(1);
    await expect(rowB).toHaveCount(1);
    await expect(rowC).toHaveCount(1);
    await expect(rowA).toContainText(shipNo);
    await expect(rowA).toContainText(specA);
    await expect(rowA.locator('td').nth(3)).toHaveText('2');
    await expect(rowA.locator('td').nth(4)).toHaveText('1');
    await expect(rowA.locator('td').nth(5)).toHaveText('5.75');
    await expect(rowB).toContainText(specB);
    await expect(rowB.locator('td').nth(5)).toHaveText('4.125');
    await expect(rowC).toContainText('未填规格');
    await expect(rowC.locator('td').nth(5)).toHaveText('1');
    await expect(pageRoot.getByRole('button', { name: '查看详情', exact: true }))
      .toHaveCount(3);

    const pageText = await pageRoot.textContent();
    expect(pageText).not.toMatch(/差异|库存|累计出库|实际库位|在库状态|实收数量/);
    await expect(pageRoot).not.toContainText(sourceA1);
    expect(await pageRoot.getByRole('button', { name: /编辑|删除|实收|出库|移库/ }).count())
      .toBe(0);

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const measurements = [];
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await scrollContentTo(page, '.prewarehouse-pool-list');
      const layout = await layoutMetrics(page, '.prewarehouse-pools-page');
      expect(layout.horizontalOverflow, `pool list ${size.label}`).toBe(false);
      expect(layout.listVisibleInViewport, `pool list visible ${size.label}`).toBe(true);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `147-pool-list-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, surface: 'pool-list', layout });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await rowA.getByRole('button', { name: '查看详情', exact: true }).click();
    const detailDialog = page.getByRole('dialog');
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.getByRole('heading', {
      name: '同名货池详情',
      exact: true,
    })).toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: '货池摘要', exact: true }))
      .toBeVisible();
    await expect(detailDialog.getByRole('heading', { name: '来源明细', exact: true }))
      .toBeVisible();
    const detailField = (label) => detailDialog
      .locator('.prewarehouse-detail-field')
      .filter({ hasText: label });
    await expect(detailField('工程号（船号）').locator('.prewarehouse-detail-value'))
      .toHaveText(shipNo);
    await expect(detailField('物资名称').locator('.prewarehouse-detail-value'))
      .toHaveText(nameA);
    await expect(detailField('物资规格（托盘描述）').locator('.prewarehouse-detail-value'))
      .toHaveText(specA);
    await expect(detailField('来源行数').locator('.prewarehouse-detail-value'))
      .toHaveText('2');
    await expect(detailField('来源清单数').locator('.prewarehouse-detail-value'))
      .toHaveText('1');
    await expect(detailField('应收数量合计').locator('.prewarehouse-detail-value'))
      .toHaveText('5.75');
    await expect(detailField('首次入池时间').locator('.prewarehouse-detail-value'))
      .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    await expect(detailField('追加时间').locator('.prewarehouse-detail-value'))
      .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

    const linesTable = detailDialog.getByTestId('prewarehouse-pool-lines-table');
    await expect(linesTable).toBeVisible();
    await expect(linesTable.locator('thead th')).toHaveText([
      '来源行号', '图号', '物资名称', '单位', '重量', '应收数量', '送货单号',
      'PO号/行号', '改单号', '供应商', '收货日期', '清单来源存放位置', '备注',
    ]);
    await expect(linesTable.locator('tbody tr')).toHaveCount(2);
    for (const [index, line] of detailA.lines.entries()) {
      await expect(linesTable.locator('tbody tr').nth(index).locator('td'))
        .toHaveText(expectedLineCells(line));
    }
    const firstCells = expectedLineCells(detailA.lines[0]);
    expect(firstCells).toEqual([
      '3', drawingA1, nameA, '件', '12.5', '2.5', noteA1,
      `${poA1} / 10`, coA1, supplierA, '2026-12-23', sourceA1, remarkA1,
    ]);
    expect(expectedLineCells(detailA.lines[1])).toEqual([
      '4', drawingA2, nameA, '件', '—', '3.25', '—', '—', '—', '—', '—',
      sourceA2, '—',
    ]);

    const detailText = await detailDialog.textContent();
    expect(detailText).not.toMatch(/差异|库存|累计出库|实际库位|在库状态|实收数量/);
    await expect(detailDialog).not.toContainText('托盘号');
    await expect(detailDialog).not.toContainText('raw_data');
    expect(await detailDialog.getByRole('button', {
      name: /编辑|删除|实收|出库|移库/,
    }).count()).toBe(0);

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.modal');
      expect(layout.horizontalOverflow, `pool detail ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `147-pool-detail-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, surface: 'pool-detail', layout });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await detailDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detailDialog).toHaveCount(0);
    await rowB.locator('td').nth(1).click();
    await expect(detailDialog).toBeVisible();
    await expect(detailDialog.locator('.prewarehouse-detail-field')
      .filter({ hasText: '物资规格（托盘描述）' })
      .locator('.prewarehouse-detail-value')).toHaveText(specB);
    await expect(detailDialog).toContainText(nameB);
    await expect(detailDialog.getByTestId('prewarehouse-pool-lines-table')
      .locator('tbody tr')).toHaveCount(1);
    await expect(detailDialog.getByTestId('prewarehouse-pool-lines-table')
      .locator('tbody tr').locator('td'))
      .toHaveText(expectedLineCells(detailB.lines[0]));
    await detailDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detailDialog).toHaveCount(0);

    await keyword.fill(`  ${specB}  `);
    await queryButton.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(specB);
    await expect(listRows).toHaveCount(1);
    await expect(listRows.first()).toContainText(nameB);
    await expect(listRows.first()).not.toContainText(nameA);
    expect(new URL(page.url()).searchParams.has('offset')).toBe(false);
    await page.reload();
    await expect(pageRoot.getByRole('heading', {
      name: '待实收同名货池',
      exact: true,
    })).toBeVisible();
    await expect(pageRoot.getByLabel('关键词')).toHaveValue(specB);
    await expect(listRows).toHaveCount(1);
    await expect(listRows.first()).toContainText(nameB);
    expect(new URL(page.url()).searchParams.get('q')).toBe(specB);

    const observedPaths = [...new Set(observedReadRequests.map((request) => request.path))];
    expect(observedReadRequests.every((request) => request.method === 'GET')).toBe(true);
    expect(observedPaths).toContain(`/api${POOLS_PATH}`);
    expect(observedPaths.some((pathName) => pathName.startsWith(`/api${POOLS_PATH}/`))).toBe(true);
    expect(observedPaths.some((pathName) => pathName.includes('/pallet-groups'))).toBe(false);
    expect(observedPaths.some((pathName) => pathName.includes('/in-stock'))).toBe(false);

    const inStockQuery = new URLSearchParams({
      warehouse_id: '1',
      limit: '200',
      offset: '0',
      has_pallet: 'false',
      q: shipNo,
    });
    const inStockResponse = await api.rawGet(`${IN_STOCK_PATH}?${inStockQuery.toString()}`);
    expect(inStockResponse.status, inStockResponse.text).toBe(200);
    expect(inStockResponse.body.total).toBe(0);
    expect(inStockResponse.body.objects).toEqual([]);

    await page.goto(`/shipyard-prewarehouse/locations?${inStockQuery.toString()}`);
    const inStockRoot = page.getByTestId('prewarehouse-locations-page');
    await expect(inStockRoot.getByRole('heading', { name: '在库状态', exact: true }))
      .toBeVisible();
    await expect(inStockRoot.getByTestId('prewarehouse-instock-no-match')).toBeVisible();
    await expect(inStockRoot.getByTestId('prewarehouse-instock-no-match'))
      .toContainText('没有符合条件的在库对象。');
    const inStockUrl = new URL(page.url());
    expect(inStockUrl.searchParams.get('q')).toBe(shipNo);
    expect(inStockUrl.searchParams.get('has_pallet')).toBe('false');
    expect(await inStockRoot.locator('.data-table tbody').textContent())
      .not.toContain(nameA);

    const poolSummaries = pools.map((pool) => {
      const detail = detailBodies[pool.pool_id];
      return {
        pool_id: pool.pool_id,
        item_name: pool.item_name,
        specification: pool.specification,
        line_count: pool.line_count,
        api_line_count: detail.lines.length,
        import_count: pool.import_count,
        listed_quantity_total: pool.listed_quantity_total,
        sum_line_listed_quantity: sumDecimal(
          detail.lines.map((line) => line.listed_quantity),
        ).toString(),
      };
    });
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '147-layout-metrics.json'),
      `${JSON.stringify({
        source: 'prewarehouse-pools.spec.js',
        measurements,
        reconciliation: {
          apiTotal: poolsResponse.body.total,
          pools: poolSummaries,
          lineTotal: pools.reduce((sum, pool) => sum + pool.line_count, 0),
          inStockHasPalletFalseTotal: inStockResponse.body.total,
        },
        readPaths: observedPaths,
      }, null, 2)}\n`,
    );
  } finally {
    await api.dispose();
  }
});

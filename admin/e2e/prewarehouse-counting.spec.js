import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import { XLSX_MIME, buildInboundXlsx, uniqueTag } from './inbound-helpers.js';

// F150: import a real mixed workbook through the admin UI, open/register/close
// counting sessions through the public B148 API, and watch the read-only admin
// page pick the changes up by automatic polling, manual refresh, and explicit
// tab navigation. run.ps1 backs up and restores sentry around this spec.
test.setTimeout(180_000);

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/150',
);
const BASE = '/shipyard/prewarehouse/counting';
const NOTES_PATH = `${BASE}/delivery-notes`;
const SESSIONS_PATH = `${BASE}/sessions`;
const CHECKLISTS_PATH = `${BASE}/checklists`;

const STATUS_LABELS = {
  NOT_STARTED: '未开始',
  OPEN: '登记中',
  CLOSED: '已结束',
};
const OUTCOME_LABELS = {
  PENDING: '待定',
  NORMAL: '正常',
  SHORTAGE: '缺件',
  OVER: '超收',
};

function textOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function displayQuantity(value) {
  if (value === null || value === undefined || value === '') return '—';
  const text = String(value).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [whole, fraction = ''] = unsigned.split('.');
  const trimmedFraction = fraction.replace(/0+$/, '');
  const trimmedWhole = whole.replace(/^0+(?=\d)/, '');
  const body = trimmedFraction ? `${trimmedWhole}.${trimmedFraction}` : trimmedWhole;
  return negative && body !== '0' ? `-${body}` : body;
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

function progressCounts(row) {
  return {
    pallet: `${row.pallet_registered} / ${row.pallet_unregistered} / ${row.pallet_total}`,
    pool: `${row.pool_registered} / ${row.pool_unregistered} / ${row.pool_total}`,
    lines: `${row.line_registered} / ${row.line_unregistered} / ${row.line_total}`,
  };
}

function expectedChecklistCells(line) {
  return [
    textOrDash(line.delivery_note_no),
    textOrDash(line.ship_no),
    line.pallet_no
      ? textOrDash(line.pallet_no)
      : `无托盘池：${textOrDash(line.item_name)}`,
    textOrDash(line.item_name),
    textOrDash(line.specification),
    textOrDash(line.drawing_no),
    displayQuantity(line.listed_quantity),
    line.outcome === 'PENDING' || line.actual_quantity === null
      || line.actual_quantity === undefined
      ? '—'
      : displayQuantity(line.actual_quantity),
    line.session_status ? STATUS_LABELS[line.session_status] || line.session_status : '—',
    line.registered ? '已登记' : '未登记',
    OUTCOME_LABELS[line.outcome] || textOrDash(line.outcome),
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

async function layoutMetrics(page, rootSelector, tableSelector) {
  return page.evaluate(({ rootSelector: root, tableSelector: tables }) => {
    const doc = document.documentElement;
    const content = document.querySelector('.content');
    const rootNode = document.querySelector(root);
    const isModal = Boolean(rootNode?.classList.contains('modal'));
    const modalBody = isModal ? rootNode.querySelector('.modal-body') : null;
    const tableNodes = [...document.querySelectorAll(tables)];
    const tableOverflow = tableNodes.some(
      (table) => table.scrollWidth > table.clientWidth + 1,
    );
    const listSection = document.querySelector('.prewarehouse-counting-panel');
    const listRect = listSection?.getBoundingClientRect();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      docClientWidth: doc.clientWidth,
      docScrollWidth: doc.scrollWidth,
      contentClientWidth: content?.clientWidth ?? null,
      contentScrollWidth: content?.scrollWidth ?? null,
      rootClientWidth: rootNode?.clientWidth ?? null,
      rootScrollWidth: rootNode?.scrollWidth ?? null,
      modalBodyClientWidth: modalBody?.clientWidth ?? null,
      modalBodyScrollWidth: modalBody?.scrollWidth ?? null,
      tableWrapperCount: tableNodes.length,
      tableMaxScrollDelta: tableNodes.length
        ? Math.max(...tableNodes.map((table) => table.scrollWidth - table.clientWidth))
        : 0,
      horizontalOverflow: Boolean(
        doc.scrollWidth > doc.clientWidth + 1
        || (content && content.scrollWidth > content.clientWidth + 1)
        || (rootNode && rootNode.scrollWidth > rootNode.clientWidth + 1)
        || (modalBody && modalBody.scrollWidth > modalBody.clientWidth + 1)
        || tableOverflow,
      ),
      panelTop: listRect ? Math.round(listRect.top) : null,
      panelVisibleInViewport: Boolean(
        listRect && listRect.top < window.innerHeight - 60,
      ),
    };
  }, { rootSelector, tableSelector });
}

function expectNoWriteButtons(dialog) {
  return dialog.getByRole('button', { name: /编辑|删除|实收|出库|移库|登记|结束|提交|保存/ })
    .count();
}

test('F150 前置仓清点：真实导入、进度自动/手动刷新、详情对账、关闭后齐套变化与只读约束', async ({ page }) => {
  const api = await createApi('manager');
  const observedReadRequests = [];
  try {
    await loginAs(page, 'manager');
    await page.setViewportSize({ width: 1440, height: 900 });

    const tag = uniqueTag('f150');
    const upperTag = tag.toUpperCase();
    const noteA = `DN-150-A-${upperTag}`;
    const noteB = `DN-150-B-${upperTag}`;
    const noteC = `DN-150-C-${upperTag}`;
    const shipA = `H-150-A-${upperTag}`;
    const shipB = `H-150-B-${upperTag}`;
    const shipC = `H-150-C-${upperTag}`;
    const palletA = `P-150-A-${upperTag}`;
    const palletB = `P-150-B-${upperTag}`;
    const palletC = `P-150-C-${upperTag}`;
    const drawingAPallet = `D-150-A-P-${upperTag}`;
    const drawingAPool = `D-150-A-L-${upperTag}`;
    const drawingB1 = `D-150-B-1-${upperTag}`;
    const drawingB2 = `D-150-B-2-${upperTag}`;
    const drawingBPool = `D-150-B-L-${upperTag}`;
    const drawingC = `D-150-C-1-${upperTag}`;
    const nameAPallet = `A托盘物资-${tag}`;
    const nameAPool = `A池物资-${tag}`;
    const nameB1 = `B托盘物资一-${tag}`;
    const nameB2 = `B托盘物资二-${tag}`;
    const nameBPool = `B池物资-${tag}`;
    const nameC = `C托盘物资-${tag}`;
    const specAPool = `A池规格-${tag}`;
    const specBPool = `B池规格-${tag}`;
    const locationA = `E2E-150-A-${upperTag}`;
    const locationB = `E2E-150-B-${upperTag}`;
    const sourceBShared = `来源-B-P-${tag}`;
    const fileName = `F150前置仓清点-${tag}.xlsx`;
    const supplier = `供应商-${tag}`;
    const headers = [
      '工程号（船号）', '托盘号', '托盘描述', '图号', '物资名称', '单位', '重量(kg)',
      '到货数量', '送货单号', 'PO号', 'PO行号', '改单号', '供应商', '收货日期',
      '存放位置', '备注',
    ];
    const row = (
      shipNo,
      palletNo,
      palletDescription,
      drawingNo,
      itemName,
      quantity,
      deliveryNoteNo,
      poSuffix,
      index,
      location,
    ) => [
      shipNo, palletNo, palletDescription, drawingNo, itemName, '件', quantity, quantity,
      deliveryNoteNo, `PO-150-${upperTag}-${poSuffix}`, String(index),
      `CO-150-${upperTag}-${poSuffix}`, supplier, '2026-12-25', location,
      `备注-${tag}-${poSuffix}`,
    ];
    const rows = [
      headers,
      row(shipA, palletA, `A托盘规格-${tag}`, drawingAPallet, nameAPallet, 5,
        noteA, 'A-P', 1, `来源-A-P-${tag}`),
      row(shipA, '/', specAPool, drawingAPool, nameAPool, 7,
        noteA, 'A-L', 2, `来源-A-L-${tag}`),
      row(shipB, palletB, `B托盘规格-${tag}`, drawingB1, nameB1, 5,
        noteB, 'B-1', 3, sourceBShared),
      row(shipB, palletB, `B托盘规格-${tag}`, drawingB2, nameB2, 8,
        noteB, 'B-2', 4, sourceBShared),
      row(shipB, '／', specBPool, drawingBPool, nameBPool, 3,
        noteB, 'B-L', 5, `来源-B-L-${tag}`),
      row(shipC, palletC, `C托盘规格-${tag}`, drawingC, nameC, 2,
        noteC, 'C-1', 6, `来源-C-1-${tag}`),
    ];

    await page.getByRole('link', { name: '前置仓到货', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await page.getByRole('button', { name: '导入交货明细', exact: true }).click();
    const importDialog = page.getByRole('dialog');
    await importDialog.locator('#prewarehouse-import-file').setInputFiles({
      name: fileName,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx(rows, '清点数据'),
    });
    const importResponsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/shipyard/prewarehouse/imports')
        && response.request().method() === 'POST',
    );
    await importDialog.getByRole('button', { name: '导入', exact: true }).click();
    const importResponse = await importResponsePromise;
    expect(importResponse.status(), await importResponse.text()).toBe(201);
    const imported = await importResponse.json();
    expect(imported).toMatchObject({
      warehouse_id: 1,
      source_file_name: fileName,
      pallet_group_count: 3,
      item_count: 4,
      pool_count: 2,
      pool_line_count: 2,
    });
    expect(imported.import_id).toBeTruthy();
    await expect(importDialog).toHaveCount(0);

    const notice = page.getByTestId('prewarehouse-import-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(
      '导入完成：3 个托盘组、4 条物资；2 个同名货池、2 条待实收行。',
    );
    await expect(notice.getByTestId('prewarehouse-pools-link'))
      .toHaveText('查看待实收同名货池');

    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/shipyard/prewarehouse/')) {
        observedReadRequests.push({
          method: request.method(),
          path: url.pathname,
          query: url.search,
        });
      }
    });

    await page.getByRole('link', { name: '前置仓清点', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting$/);
    await expect(page.getByRole('link', { name: '前置仓清点', exact: true }))
      .toHaveClass(/active/);
    const pageRoot = page.getByTestId('prewarehouse-counting-page');
    await expect(pageRoot.getByRole('heading', { name: '前置仓清点', exact: true }))
      .toBeVisible();
    await expect(pageRoot.getByTestId('prewarehouse-counting-disclaimer')).toHaveText(
      '清点只反映本次到货；本次未登记不代表清单最终结论。',
    );
    await expect(pageRoot.getByRole('tab', { name: '送货单进度', exact: true }))
      .toHaveAttribute('aria-selected', 'true');
    await expect(pageRoot.getByRole('tab', { name: '清单齐套', exact: true }))
      .toHaveAttribute('aria-selected', 'false');

    const progressHeaders = pageRoot.locator(
      '.prewarehouse-counting-progress-list .data-table thead th',
    );
    await expect(progressHeaders).toHaveText([
      '送货单号',
      '船号',
      '状态',
      '托盘（已登记 / 未登记 / 共）',
      '无托盘货池（已登记 / 未登记 / 共）',
      '行（已登记 / 未登记 / 共）',
      '操作',
    ]);
    const progressRows = pageRoot.locator(
      '.prewarehouse-counting-progress-list .data-table tbody tr',
    );
    const rowA = progressRows.filter({ hasText: noteA });
    const rowB = progressRows.filter({ hasText: noteB });
    const rowC = progressRows.filter({ hasText: noteC });
    await expect(rowA).toHaveCount(1);
    await expect(rowB).toHaveCount(1);
    await expect(rowC).toHaveCount(1);
    await expect(rowA).toContainText('未开始');
    await expect(rowB).toContainText('未开始');
    await expect(rowC).toContainText('尚未开始，需在小程序开单登记');
    await expect(rowC.getByRole('button', { name: '查看详情', exact: true }))
      .toHaveCount(0);
    await rowC.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const openA = await api.rawPost(`${SESSIONS_PATH}`, {
      warehouse_id: 1,
      delivery_note_no: noteA,
    }, `开单 ${noteA}`);
    expect(openA.status, openA.text).toBe(201);
    expect(openA.body.reason).toBe('created');
    expect(openA.body.session.status).toBe('OPEN');
    const sessionA = openA.body.session.session_id;
    expect(sessionA).toBeTruthy();
    const openB = await api.rawPost(`${SESSIONS_PATH}`, {
      warehouse_id: 1,
      delivery_note_no: noteB,
    }, `开单 ${noteB}`);
    expect(openB.status, openB.text).toBe(201);
    expect(openB.body.reason).toBe('created');
    const sessionB = openB.body.session.session_id;
    expect(sessionB).toBeTruthy();

    // No page reload/click: the 5-second poll must discover both OPEN sessions.
    await expect(rowA).toContainText('登记中', { timeout: 15_000 });
    await expect(rowB).toContainText('登记中', { timeout: 15_000 });
    await expect(rowA).not.toContainText('尚未开始，需在小程序开单登记');
    await expect(rowC).toContainText('未开始');

    const palletObjectA = openA.body.objects.find(
      (object) => object.object_type === 'PALLET_GROUP',
    );
    expect(palletObjectA).toBeTruthy();
    const registeredA = await api.rawPost(
      `${SESSIONS_PATH}/${sessionA}/registrations`,
      {
        object_type: 'PALLET_GROUP',
        object_id: palletObjectA.object_id,
        actual_storage_location: locationA,
        lines: palletObjectA.lines.map((line) => ({
          line_id: line.line_id,
          actual_quantity: line.listed_quantity,
        })),
      },
      `登记 A 托盘 ${noteA}`,
    );
    expect(registeredA.status, registeredA.text).toBe(201);
    expect(registeredA.body.reason).toBe('registered');
    expect(registeredA.body.session).toMatchObject({
      status: 'OPEN',
      pallet_registered: 1,
      pallet_unregistered: 0,
      pool_registered: 0,
      pool_unregistered: 1,
      line_registered: 1,
      line_unregistered: 1,
    });

    // While the page stays visible, B148's registration must arrive via auto poll.
    await expect(rowA.locator('td').nth(3)).toHaveText('1 / 0 / 1', { timeout: 15_000 });
    await expect(rowA.locator('td').nth(4)).toHaveText('0 / 1 / 1');
    await expect(rowA.locator('td').nth(5)).toHaveText('1 / 1 / 2');
    await expect(rowB.locator('td').nth(3)).toHaveText('0 / 1 / 1');
    await expect(rowB.locator('td').nth(5)).toHaveText('0 / 3 / 3');

    const notesAfterAApi = await api.rawGet(`${NOTES_PATH}?warehouse_id=1`);
    expect(notesAfterAApi.status, notesAfterAApi.text).toBe(200);
    const noteAFromApi = notesAfterAApi.body.delivery_notes.find(
      (note) => note.delivery_note_no === noteA,
    );
    expect(noteAFromApi.session_id).toBe(sessionA);
    expect(progressCounts(noteAFromApi)).toEqual({
      pallet: '1 / 0 / 1',
      pool: '0 / 1 / 1',
      lines: '1 / 1 / 2',
    });

    // Open the A detail: counts, registered/unregistered sections and actuals all
    // come from the freshly returned B148 payload.
    await rowA.getByRole('button', { name: '查看详情', exact: true }).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', {
      name: `送货单清点详情 · ${noteA}`,
      exact: true,
    })).toBeVisible();
    const detailField = (scope, label) => scope
      .locator('.prewarehouse-detail-field')
      .filter({ hasText: label });
    const sessionAfterA = registeredA.body.session;
    await expect(detailField(dialog, '托盘（已登记 / 未登记 / 共）')
      .locator('.prewarehouse-detail-value')).toHaveText(
      `${sessionAfterA.pallet_registered} / ${sessionAfterA.pallet_unregistered} / ${sessionAfterA.pallet_total}`,
    );
    await expect(detailField(dialog, '无托盘货池（已登记 / 未登记 / 共）')
      .locator('.prewarehouse-detail-value')).toHaveText(
      `${sessionAfterA.pool_registered} / ${sessionAfterA.pool_unregistered} / ${sessionAfterA.pool_total}`,
    );
    await expect(detailField(dialog, '行（已登记 / 未登记 / 共）')
      .locator('.prewarehouse-detail-value')).toHaveText(
      `${sessionAfterA.line_registered} / ${sessionAfterA.line_unregistered} / ${sessionAfterA.line_total}`,
    );
    await expect(detailField(dialog, '开单人').locator('.prewarehouse-detail-value'))
      .toHaveText(sessionAfterA.opened_by);
    await expect(detailField(dialog, '开单时间').locator('.prewarehouse-detail-value'))
      .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    await expect(detailField(dialog, '结束人').locator('.prewarehouse-detail-value'))
      .toHaveText('—');
    await expect(detailField(dialog, '结束时间').locator('.prewarehouse-detail-value'))
      .toHaveText('—');

    const objectsAfterA = registeredA.body.objects;
    const unregisteredA = dialog.getByTestId('prewarehouse-counting-unregistered-objects');
    const registeredSectionA = dialog.getByTestId('prewarehouse-counting-registered-objects');
    await expect(unregisteredA).toContainText(
      `未登记对象（${objectsAfterA.filter((object) => !object.registered).length}）`,
    );
    await expect(unregisteredA.getByTestId('prewarehouse-counting-object')).toHaveCount(
      objectsAfterA.filter((object) => !object.registered).length,
    );
    await expect(registeredSectionA).toContainText(
      `已登记对象（${objectsAfterA.filter((object) => object.registered).length}）`,
    );
    await expect(registeredSectionA.getByTestId('prewarehouse-counting-object')).toHaveCount(
      objectsAfterA.filter((object) => object.registered).length,
    );
    await expect(unregisteredA).toContainText(nameAPool);
    await expect(unregisteredA).toContainText(specAPool);
    await expect(unregisteredA.getByTestId('prewarehouse-counting-registration'))
      .toHaveCount(0);
    const registeredPalletCard = registeredSectionA.locator(
      `[data-testid="prewarehouse-counting-object"][data-object-id="${palletObjectA.object_id}"]`,
    );
    await expect(registeredPalletCard).toHaveCount(1);
    await expect(registeredPalletCard).toContainText(palletA);
    await expect(registeredPalletCard).toContainText(locationA);
    await expect(registeredPalletCard).toContainText(
      registeredA.body.objects.find((object) => object.registered)
        .registration.recorded_by,
    );
    await expect(registeredPalletCard.getByTestId('prewarehouse-counting-registration'))
      .toContainText('实际库位');
    await expect(registeredPalletCard.getByTestId('prewarehouse-counting-object-lines')
      .locator('tbody tr')).toHaveCount(palletObjectA.lines.length);
    await expect(registeredPalletCard.getByTestId('prewarehouse-counting-object-lines')
      .locator('tbody tr').first().locator('td').nth(4))
      .toHaveText(displayQuantity(registeredA.body.objects
        .find((object) => object.registered).registration.lines[0].actual_quantity));
    await expect(dialog).not.toContainText(noteC);
    expect(await dialog.textContent()).not.toMatch(/差异|库存数量|累计出库|实际在库/);
    expect(await expectNoWriteButtons(dialog)).toBe(0);
    await expect(dialog).not.toContainText('POISON');

    const measurements = [];
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(
        page,
        '.modal',
        '.modal .shipyard-table-wrap',
      );
      expect(layout.horizontalOverflow, `progress detail ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `150-progress-detail-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, surface: 'progress-detail', layout });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await dialog.locator('.modal-body').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(registeredPalletCard).toBeInViewport();
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, '150-progress-detail-registered-1280x800.png'),
    });
    const registeredLayout = await layoutMetrics(
      page,
      '.modal',
      '.modal .shipyard-table-wrap',
    );
    expect(registeredLayout.horizontalOverflow, 'progress detail registered 1280x800')
      .toBe(false);
    measurements.push({
      viewport: '1280x800',
      surface: 'progress-detail-registered',
      layout: registeredLayout,
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const palletObjectB = openB.body.objects.find(
      (object) => object.object_type === 'PALLET_GROUP',
    );
    expect(palletObjectB).toBeTruthy();
    expect(palletObjectB.lines).toHaveLength(2);
    const actualsByDrawing = {
      [drawingB1]: '5',
      [drawingB2]: '9',
    };
    const registeredB = await api.rawPost(
      `${SESSIONS_PATH}/${sessionB}/registrations`,
      {
        object_type: 'PALLET_GROUP',
        object_id: palletObjectB.object_id,
        actual_storage_location: locationB,
        lines: palletObjectB.lines.map((line) => ({
          line_id: line.line_id,
          actual_quantity: actualsByDrawing[line.drawing_no],
        })),
      },
      `登记 B 托盘 ${noteB}`,
    );
    expect(registeredB.status, registeredB.text).toBe(201);
    expect(registeredB.body.session).toMatchObject({
      status: 'OPEN',
      pallet_registered: 1,
      pallet_unregistered: 0,
      pool_registered: 0,
      pool_unregistered: 1,
      line_registered: 2,
      line_unregistered: 1,
    });

    // Manual refresh must be available in progress even while polling is active.
    const progressRefreshButton = pageRoot.getByRole('button', {
      name: '刷新',
      exact: true,
    });
    const notesRequestsBeforeManual = observedReadRequests.filter(
      (request) => request.path === `/api${NOTES_PATH}`,
    ).length;
    await expect(progressRefreshButton).toBeEnabled();
    await progressRefreshButton.click();
    await expect.poll(() => observedReadRequests.filter(
      (request) => request.path === `/api${NOTES_PATH}`,
    ).length, { timeout: 10_000 }).toBeGreaterThan(notesRequestsBeforeManual);
    await expect(rowB.locator('td').nth(3)).toHaveText('1 / 0 / 1');
    await expect(rowB.locator('td').nth(4)).toHaveText('0 / 1 / 1');
    await expect(rowB.locator('td').nth(5)).toHaveText('2 / 1 / 3');
    await expect(pageRoot.getByTestId('prewarehouse-counting-last-updated'))
      .toHaveText(/^最近更新：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Before closing B both sessions are OPEN: every line is PENDING, including
    // an already-registered line, and its actual is rendered as an em dash.
    await pageRoot.getByRole('tab', { name: '清单齐套', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting\?tab=checklists$/);
    const checklistRoot = pageRoot.getByTestId('prewarehouse-counting-checklists');
    await expect(checklistRoot).toBeVisible();
    await expect(checklistRoot.getByTestId('prewarehouse-counting-checklist-disclaimer'))
      .toHaveText('未结束的送货单待定；已结束但未登记的行实收按 0，缺件/超收逐行判断。');
    const checklistRows = pageRoot.locator(
      '.prewarehouse-counting-checklists-list .data-table tbody tr',
    );
    const checklistRow = checklistRows.filter({ hasText: fileName });
    await expect(checklistRow).toHaveCount(1);
    const checklistCells = checklistRow.locator('td');
    await expect(checklistCells.nth(2)).toHaveText('6');
    await expect(checklistCells.nth(3)).toHaveText('0');
    await expect(checklistCells.nth(4)).toHaveText('0');
    await expect(checklistCells.nth(5)).toHaveText('0');
    await expect(checklistCells.nth(6)).toHaveText('30');
    await expect(checklistCells.nth(7)).toHaveText('0');

    await checklistRow.getByRole('button', { name: '查看明细', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', {
      name: `清单齐套明细 · ${fileName}`,
      exact: true,
    })).toBeVisible();
    const preCloseLines = dialog.getByTestId('prewarehouse-counting-checklist-lines')
      .locator('tbody tr');
    await expect(preCloseLines).toHaveCount(6);
    const registeredButOpenRow = preCloseLines.filter({ hasText: drawingB1 });
    await expect(registeredButOpenRow).toHaveCount(1);
    await expect(registeredButOpenRow.locator('td').nth(7)).toHaveText('—');
    await expect(registeredButOpenRow.locator('td').nth(8)).toHaveText('登记中');
    await expect(registeredButOpenRow.locator('td').nth(9)).toHaveText('已登记');
    await expect(registeredButOpenRow.locator('td').nth(10)).toHaveText('待定');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    const closeB = await api.rawPost(
      `${SESSIONS_PATH}/${sessionB}/close`,
      {},
      `关闭 ${noteB}`,
    );
    expect(closeB.status, closeB.text).toBe(200);
    expect(closeB.body.reason).toBe('closed');
    expect(closeB.body.session.status).toBe('CLOSED');

    // The checklist tab is independent and re-fetchable: manual refresh shows
    // B's closed outcomes while OPEN A and NOT_STARTED C stay PENDING.
    const checklistRefresh = checklistRoot.getByRole('button', {
      name: '刷新',
      exact: true,
    });
    await expect(checklistRefresh).toBeEnabled();
    await checklistRefresh.click();
    await expect(checklistCells.nth(2)).toHaveText('3');
    await expect(checklistCells.nth(3)).toHaveText('1');
    await expect(checklistCells.nth(4)).toHaveText('1');
    await expect(checklistCells.nth(5)).toHaveText('1');
    await expect(checklistCells.nth(6)).toHaveText('30');
    await expect(checklistCells.nth(7)).toHaveText('14');
    await expect(checklistRow).toContainText(fileName);
    await expect(checklistRow).toContainText('工作表：清点数据');

    // Going back to progress mounts a fresh poll and reads B's CLOSED status.
    await pageRoot.getByRole('tab', { name: '送货单进度', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting\?tab=progress$/);
    await expect(pageRoot.getByTestId('prewarehouse-counting-progress')).toBeVisible();
    await expect(rowA).toContainText('登记中');
    await expect(rowB).toContainText('已结束');
    await expect(rowC).toContainText('未开始');
    await expect(rowC).toContainText('尚未开始，需在小程序开单登记');
    await expect(rowC.getByRole('button', { name: '查看详情', exact: true }))
      .toHaveCount(0);
    await expect(rowB.locator('td').nth(3)).toHaveText('1 / 0 / 1');
    await expect(rowB.locator('td').nth(4)).toHaveText('0 / 1 / 1');
    await expect(rowB.locator('td').nth(5)).toHaveText('2 / 1 / 3');

    const finalNotesResponse = await api.rawGet(`${NOTES_PATH}?warehouse_id=1`);
    expect(finalNotesResponse.status, finalNotesResponse.text).toBe(200);
    const finalNotes = Object.fromEntries(
      finalNotesResponse.body.delivery_notes
        .filter((note) => [noteA, noteB, noteC].includes(note.delivery_note_no))
        .map((note) => [note.delivery_note_no, note]),
    );
    expect(finalNotes[noteA].status).toBe('OPEN');
    expect(finalNotes[noteB].status).toBe('CLOSED');
    expect(finalNotes[noteC].status).toBe('NOT_STARTED');
    expect(finalNotes[noteC].session_id).toBeNull();
    for (const [noteNo, rowLocator] of [
      [noteA, rowA],
      [noteB, rowB],
      [noteC, rowC],
    ]) {
      const expected = progressCounts(finalNotes[noteNo]);
      await expect(rowLocator.locator('td').nth(3)).toHaveText(expected.pallet);
      await expect(rowLocator.locator('td').nth(4)).toHaveText(expected.pool);
      await expect(rowLocator.locator('td').nth(5)).toHaveText(expected.lines);
    }

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await scrollContentTo(page, '.prewarehouse-counting-progress-panel');
      const layout = await layoutMetrics(
        page,
        '.prewarehouse-counting-page',
        '.prewarehouse-counting-progress-list .data-table-wrapper',
      );
      expect(layout.horizontalOverflow, `progress list ${size.label}`).toBe(false);
      expect(layout.panelVisibleInViewport, `progress list visible ${size.label}`).toBe(true);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `150-progress-list-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, surface: 'progress-list', layout });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Switch back to the checklist tab, reload (URL tab must survive), then
    // reconcile list/detail/summary against API and the rendered rows.
    await pageRoot.getByRole('tab', { name: '清单齐套', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting\?tab=checklists$/);
    await expect(pageRoot.getByTestId('prewarehouse-counting-checklists')).toBeVisible();
    await page.reload();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting\?tab=checklists$/);
    await expect(pageRoot.getByRole('tab', { name: '清单齐套', exact: true }))
      .toHaveAttribute('aria-selected', 'true');
    await expect(pageRoot.getByTestId('prewarehouse-counting-checklists')).toBeVisible();
    const reloadedChecklistRow = pageRoot.locator(
      '.prewarehouse-counting-checklists-list .data-table tbody tr',
    ).filter({ hasText: fileName });
    await expect(reloadedChecklistRow).toHaveCount(1);
    const reloadedChecklistCells = reloadedChecklistRow.locator('td');
    await expect(reloadedChecklistCells.nth(2)).toHaveText('3');
    await expect(reloadedChecklistCells.nth(3)).toHaveText('1');
    await expect(reloadedChecklistCells.nth(4)).toHaveText('1');
    await expect(reloadedChecklistCells.nth(5)).toHaveText('1');
    await expect(reloadedChecklistCells.nth(6)).toHaveText('30');
    await expect(reloadedChecklistCells.nth(7)).toHaveText('14');

    const listResponse = await api.rawGet(
      `${CHECKLISTS_PATH}?warehouse_id=1&limit=200&offset=0`,
    );
    expect(listResponse.status, listResponse.text).toBe(200);
    const summary = listResponse.body.checklists.find(
      (checklist) => checklist.import_id === imported.import_id,
    );
    expect(summary, '列表 API 应包含本批导入').toBeTruthy();
    expect(summary.source_file_name).toBe(fileName);
    expect(summary.source_sheet_name).toBe('清点数据');
    expect(summary).toMatchObject({
      line_total: 6,
      pending_line_count: 3,
      normal_line_count: 1,
      shortage_line_count: 1,
      over_line_count: 1,
    });
    expect(decimalUnits(summary.listed_quantity_total)).toBe(300000n);
    expect(decimalUnits(summary.actual_quantity_total)).toBe(140000n);
    await expect(reloadedChecklistCells.nth(2)).toHaveText(String(summary.pending_line_count));
    await expect(reloadedChecklistCells.nth(3)).toHaveText(String(summary.normal_line_count));
    await expect(reloadedChecklistCells.nth(4)).toHaveText(String(summary.shortage_line_count));
    await expect(reloadedChecklistCells.nth(5)).toHaveText(String(summary.over_line_count));
    await expect(reloadedChecklistCells.nth(6))
      .toHaveText(displayQuantity(summary.listed_quantity_total));
    await expect(reloadedChecklistCells.nth(7))
      .toHaveText(displayQuantity(summary.actual_quantity_total));

    const checklistDetailResponse = await api.rawGet(
      `${CHECKLISTS_PATH}/${imported.import_id}`,
    );
    expect(checklistDetailResponse.status, checklistDetailResponse.text).toBe(200);
    const checklistDetail = checklistDetailResponse.body;
    expect(checklistDetail.checklist).toEqual(summary);
    expect(checklistDetail.lines).toHaveLength(6);
    const derived = {
      pending_line_count: checklistDetail.lines
        .filter((line) => line.outcome === 'PENDING').length,
      normal_line_count: checklistDetail.lines
        .filter((line) => line.outcome === 'NORMAL').length,
      shortage_line_count: checklistDetail.lines
        .filter((line) => line.outcome === 'SHORTAGE').length,
      over_line_count: checklistDetail.lines
        .filter((line) => line.outcome === 'OVER').length,
      listed_quantity_total: sumDecimal(
        checklistDetail.lines.map((line) => line.listed_quantity),
      ).toString(),
      actual_quantity_total: sumDecimal(
        checklistDetail.lines
          .filter((line) => line.actual_quantity !== null)
          .map((line) => line.actual_quantity),
      ).toString(),
    };
    expect(derived).toEqual({
      pending_line_count: summary.pending_line_count,
      normal_line_count: summary.normal_line_count,
      shortage_line_count: summary.shortage_line_count,
      over_line_count: summary.over_line_count,
      listed_quantity_total: decimalUnits(summary.listed_quantity_total).toString(),
      actual_quantity_total: decimalUnits(summary.actual_quantity_total).toString(),
    });

    await reloadedChecklistRow.getByRole('button', { name: '查看明细', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', {
      name: `清单齐套明细 · ${fileName}`,
      exact: true,
    })).toBeVisible();
    await expect(detailField(dialog, '来源清单文件').locator('.prewarehouse-detail-value'))
      .toHaveText(fileName);
    await expect(detailField(dialog, '工作表').locator('.prewarehouse-detail-value'))
      .toHaveText('清点数据');
    await expect(detailField(dialog, '导入时间').locator('.prewarehouse-detail-value'))
      .toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    await expect(detailField(dialog, '清单行数').locator('.prewarehouse-detail-value'))
      .toHaveText(String(summary.line_total));

    const detailHeaders = dialog.locator(
      '[data-testid="prewarehouse-counting-checklist-lines"] thead th',
    );
    await expect(detailHeaders).toHaveText([
      '送货单号', '船号', '托盘号 / 无托盘池', '物资名称', '规格', '图号',
      '应收数量', '实收数量', '会话状态', '登记情况', '齐套结果',
    ]);
    const detailRows = dialog.getByTestId('prewarehouse-counting-checklist-lines')
      .locator('tbody tr');
    await expect(detailRows).toHaveCount(checklistDetail.lines.length);
    for (const [index, line] of checklistDetail.lines.entries()) {
      await expect(detailRows.nth(index).locator('td'))
        .toHaveText(expectedChecklistCells(line));
    }
    const finalDialogText = await dialog.textContent();
    expect(finalDialogText).not.toMatch(/差异|库存数量|累计出库|实际在库/);
    expect(finalDialogText).not.toContain('POISON');
    expect(await expectNoWriteButtons(dialog)).toBe(0);

    const outcomeByDrawing = Object.fromEntries(
      checklistDetail.lines.map((line) => [line.drawing_no, line.outcome]),
    );
    expect(outcomeByDrawing).toMatchObject({
      [drawingAPallet]: 'PENDING',
      [drawingAPool]: 'PENDING',
      [drawingB1]: 'NORMAL',
      [drawingB2]: 'OVER',
      [drawingBPool]: 'SHORTAGE',
      [drawingC]: 'PENDING',
    });
    const bPoolLine = checklistDetail.lines.find(
      (line) => line.drawing_no === drawingBPool,
    );
    expect(bPoolLine).toMatchObject({
      registered: false,
      session_status: 'CLOSED',
      outcome: 'SHORTAGE',
    });
    expect(displayQuantity(bPoolLine.actual_quantity)).toBe('0');
    const aPalletLine = checklistDetail.lines.find(
      (line) => line.drawing_no === drawingAPallet,
    );
    expect(aPalletLine).toMatchObject({
      registered: true,
      actual_quantity: null,
      session_status: 'OPEN',
      outcome: 'PENDING',
    });
    const bPalletRows = checklistDetail.lines.filter(
      (line) => [drawingB1, drawingB2].includes(line.drawing_no),
    );
    expect(bPalletRows.map((line) => [line.drawing_no, displayQuantity(line.actual_quantity), line.outcome]))
      .toEqual([
        [drawingB1, '5', 'NORMAL'],
        [drawingB2, '9', 'OVER'],
      ]);

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.modal', '.modal .shipyard-table-wrap');
      expect(layout.horizontalOverflow, `checklist detail ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `150-checklist-detail-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, surface: 'checklist-detail', layout });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await scrollContentTo(page, '.prewarehouse-counting-checklist-panel');
      const layout = await layoutMetrics(
        page,
        '.prewarehouse-counting-page',
        '.prewarehouse-counting-checklists-list .data-table-wrapper',
      );
      expect(layout.horizontalOverflow, `checklist list ${size.label}`).toBe(false);
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `150-checklist-list-${size.label}.png`),
      });
      measurements.push({ viewport: size.label, surface: 'checklist-list', layout });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    const observedPaths = [...new Set(observedReadRequests.map((request) => request.path))];
    expect(observedReadRequests.length).toBeGreaterThan(0);
    expect(observedReadRequests.every((request) => request.method === 'GET')).toBe(true);
    expect(observedPaths).toContain(`/api${NOTES_PATH}`);
    expect(observedPaths).toContain(`/api${CHECKLISTS_PATH}`);
    expect(observedPaths.some((pathname) => pathname === `/api${SESSIONS_PATH}/${sessionA}`))
      .toBe(true);
    expect(observedPaths.some(
      (pathname) => pathname === `/api${CHECKLISTS_PATH}/${imported.import_id}`,
    )).toBe(true);
    expect(observedPaths.some((pathname) => (
      !pathname.startsWith(`/api${BASE}/`)
    ))).toBe(false);
    expect(observedPaths.some((pathname) => (
      /pools|pallet-groups|in-stock|receipts|exceptions/.test(pathname)
    ))).toBe(false);
    expect(await pageRoot.getByRole('button', {
      name: /编辑|删除|登记|结束|提交|保存|重开/,
    }).count()).toBe(0);

    const reconciliation = {
      import: {
        import_id: imported.import_id,
        file: fileName,
        sheet: '清点数据',
        summary: {
          pallet_group_count: imported.pallet_group_count,
          item_count: imported.item_count,
          pool_count: imported.pool_count,
          pool_line_count: imported.pool_line_count,
        },
      },
      sessions: {
        A: {
          note: noteA,
          session_id: sessionA,
          after_registration: registeredA.body.session,
          after_close: null,
        },
        B: {
          note: noteB,
          session_id: sessionB,
          after_registration: registeredB.body.session,
          after_close: closeB.body.session,
        },
        C: { note: noteC, session_id: null, status: 'NOT_STARTED' },
      },
      before_close: {
        checklist_row: {
          pending: 6, normal: 0, shortage: 0, over: 0,
          listed: '30', actual: '0',
        },
        registered_B_pallet_line_still_pending: {
          drawing_no: drawingB1,
          actual_quantity: null,
          registered: true,
          session_status: 'OPEN',
          outcome: 'PENDING',
        },
      },
      after_close: {
        checklist_summary: summary,
        checklist_rows_ui: {
          pending: '3', normal: '1', shortage: '1', over: '1',
          listed: '30', actual: '14',
        },
        derived_from_detail_lines: derived,
        lines: checklistDetail.lines.map((line) => ({
          delivery_note_no: line.delivery_note_no,
          ship_no: line.ship_no,
          pallet_no: line.pallet_no,
          item_name: line.item_name,
          specification: line.specification,
          drawing_no: line.drawing_no,
          listed_quantity: line.listed_quantity,
          actual_quantity: line.actual_quantity,
          session_status: line.session_status,
          registered: line.registered,
          outcome: line.outcome,
        })),
      },
      delivery_notes_after_close: [finalNotes[noteA], finalNotes[noteB], finalNotes[noteC]]
        .map((note) => ({
          delivery_note_no: note.delivery_note_no,
          session_id: note.session_id,
          status: note.status,
          ship_nos: note.ship_nos,
          ...progressCounts(note),
          counts: {
            pallet_total: note.pallet_total,
            pallet_registered: note.pallet_registered,
            pallet_unregistered: note.pallet_unregistered,
            pool_total: note.pool_total,
            pool_registered: note.pool_registered,
            pool_unregistered: note.pool_unregistered,
            line_total: note.line_total,
            line_registered: note.line_registered,
            line_unregistered: note.line_unregistered,
          },
          opened_by: note.opened_by,
          opened_at: note.opened_at,
          closed_by: note.closed_by,
          closed_at: note.closed_at,
        })),
      observed_page_requests: {
        all_get: observedReadRequests.every((request) => request.method === 'GET'),
        paths: observedPaths,
        request_count: observedReadRequests.length,
      },
      layout_measurements: measurements,
    };
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '150-layout-metrics.json'),
      `${JSON.stringify({
        source: 'prewarehouse-counting.spec.js',
        measurements,
      }, null, 2)}\n`,
    );
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '150-e2e-reconciliation.json'),
      `${JSON.stringify(reconciliation, null, 2)}\n`,
    );
  } finally {
    await api.dispose();
  }
});

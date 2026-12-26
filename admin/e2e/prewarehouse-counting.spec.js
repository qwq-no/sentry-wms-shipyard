import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  FIXTURES,
  PNG_MIME,
  XLSX_MIME,
  buildInboundXlsx,
  readFixture,
  uniqueTag,
} from './prewarehouse-fixtures.js';

// F156: real UI import, B152 drawing/manual groups, B154 authenticated label
// originals, the NOT_STARTED open flow, polling, registration/close by public
// APIs, and a strictly read-only detail surface. The official runner restores
// sentry after the full suite.
test.setTimeout(240_000);

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/156',
);
const BASE = '/shipyard/prewarehouse/drawing-counting';
const NOTES_PATH = `${BASE}/delivery-notes`;
const SESSIONS_PATH = `${BASE}/sessions`;
const PHOTO_PATH = `${BASE}/label-photos`;

const STATUS_LABELS = {
  NOT_STARTED: '未开始',
  OPEN: '登记中',
  CLOSED: '已清点完毕',
};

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

async function layoutMetrics(page, rootSelector) {
  return page.evaluate((selector) => {
    const doc = document.documentElement;
    const content = document.querySelector('.content');
    const roots = [...document.querySelectorAll(selector)];
    const root = roots.at(-1) || null;
    const modalBody = root?.classList.contains('modal')
      ? root.querySelector('.modal-body')
      : null;
    const tables = root ? [...root.querySelectorAll('.shipyard-table-wrap table')] : [];
    const tableDeltas = tables.map((table) => table.scrollWidth - table.clientWidth);
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      rootSelector: selector,
      docClientWidth: doc.clientWidth,
      docScrollWidth: doc.scrollWidth,
      contentClientWidth: content?.clientWidth ?? null,
      contentScrollWidth: content?.scrollWidth ?? null,
      rootClientWidth: root?.clientWidth ?? null,
      rootScrollWidth: root?.scrollWidth ?? null,
      modalBodyClientWidth: modalBody?.clientWidth ?? null,
      modalBodyScrollWidth: modalBody?.scrollWidth ?? null,
      tableWrapperCount: tables.length,
      tableMaxScrollDelta: tableDeltas.length ? Math.max(...tableDeltas) : 0,
      horizontalOverflow: Boolean(
        doc.scrollWidth > doc.clientWidth + 1
        || (content && content.scrollWidth > content.clientWidth + 1)
        || (root && root.scrollWidth > root.clientWidth + 1)
        || (modalBody && modalBody.scrollWidth > modalBody.clientWidth + 1)
        || tableDeltas.some((delta) => delta > 1),
      ),
    };
  }, rootSelector);
}

async function fieldValue(dialog, label) {
  await dialog.locator('.prewarehouse-detail-field').first().waitFor();
  const value = await dialog.evaluate((root, wantedLabel) => {
    const field = [...root.querySelectorAll('.prewarehouse-detail-field')]
      .find((node) => node.querySelector('.detail-label')?.textContent.trim() === wantedLabel);
    return field
      ? field.querySelector('.prewarehouse-detail-value')?.textContent.trim() ?? null
      : null;
  }, label);
  expect(value, `detail field ${label}`).not.toBeNull();
  return value;
}

function expectNoWriteButtons(dialog) {
  return dialog.getByRole('button', {
    name: /编辑|删除|登记|结束|提交|保存|实收|出库|移库/,
  }).count();
}

function fileFor(name, buffer) {
  return { name, mimeType: PNG_MIME, buffer };
}

test('F156 图号组清点：真实导入、未开始打开、自动轮询、组级登记与鉴权原图，关闭详情只读', async ({ page }) => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const api = await createApi('manager');
  const observedRequests = [];
  const measurements = [];
  try {
    await loginAs(page, 'manager');
    await page.setViewportSize({ width: 1440, height: 900 });

    const tag = uniqueTag('f156c');
    const upperTag = tag.toUpperCase();
    const noteA = `DN-156-A-${upperTag}`;
    const noteB = `DN-156-B-${upperTag}`;
    const noteC = `DN-156-C-${upperTag}`;
    const shipA = `H-156-A-${upperTag}`;
    const shipB = `H-156-B-${upperTag}`;
    const shipC = `H-156-C-${upperTag}`;
    const palletA1 = `P-156-A1-${upperTag}`;
    const palletA2 = `P-156-A2-${upperTag}`;
    const palletM = `P-156-M-${upperTag}`;
    const palletB = `P-156-B-${upperTag}`;
    const palletC = `P-156-C-${upperTag}`;
    const drawingA = `D-156-MULTI-${upperTag}`;
    const drawingB = `D-156-CLOSED-${upperTag}`;
    const drawingC = `D-156-OPEN-${upperTag}`;
    const nameA1 = `A组物资甲-${tag}`;
    const nameA2 = `A组物资乙-${tag}`;
    const nameManualA = `A无图号物资-${tag}`;
    const nameB = `B组物资-${tag}`;
    const nameC = `C组物资-${tag}`;
    const nameManualC = `C无图号物资-${tag}`;
    const locationA = `LOC-156-A-${upperTag}`;
    const locationB = `LOC-156-B-${upperTag}`;
    const fileName = `F156图号组清点-${tag}.xlsx`;
    const supplier = `供应商-${tag}`;
    const photoName1 = `吊牌原图-A1-${tag}.png`;
    const photoName2 = `吊牌原图-A2-${tag}.png`;
    const photoNameB = `吊牌原图-B-${tag}.png`;
    const labelBytes = readFixture(FIXTURES.labelImage);
    const labelBytes2 = Buffer.concat([labelBytes, Buffer.from('\nF156-second-photo', 'utf8')]);
    const photoBytesB = Buffer.concat([labelBytes, Buffer.from('\nF156-closed-photo', 'utf8')]);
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
    ) => [
      shipNo, palletNo, palletDescription, drawingNo, itemName, '件', quantity, quantity,
      deliveryNoteNo, `PO-156-${upperTag}-${poSuffix}`, String(index),
      `CO-156-${upperTag}-${poSuffix}`, supplier, '2026-12-26', `EXCEL-SRC-${tag}`, `备注-${poSuffix}`,
    ];
    const rows = [
      headers,
      row(shipA, palletA1, `托盘规格甲-${tag}`, drawingA, nameA1, 5, noteA, 'A1', 1),
      row(shipA, palletA2, `托盘规格乙-${tag}`, drawingA, nameA2, 8, noteA, 'A2', 2),
      row(shipA, '/', `无托规格甲-${tag}`, drawingA, nameA1, 2, noteA, 'A3', 3),
      row(shipA, palletM, `手工托盘规格-${tag}`, '/', nameManualA, 4, noteA, 'AM', 4),
      row(shipB, palletB, `B托盘规格-${tag}`, drawingB, nameB, 6, noteB, 'B1', 5),
      row(shipC, palletC, `C托盘规格-${tag}`, drawingC, nameC, 3, noteC, 'C1', 6),
      row(shipC, '/', `C无托规格-${tag}`, '／', nameManualC, 2, noteC, 'CM', 7),
    ];

    await page.getByRole('link', { name: '前置仓到货', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse$/);
    await page.getByRole('button', { name: '导入交货明细', exact: true }).click();
    const importDialog = page.getByRole('dialog');
    await importDialog.locator('#prewarehouse-import-file').setInputFiles({
      name: fileName,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx(rows, '图号组清点数据'),
    });
    const importResponsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/shipyard/prewarehouse/imports')
        && response.request().method() === 'POST',
    );
    await importDialog.getByRole('button', { name: '导入', exact: true }).click();
    const importResponse = await importResponsePromise;
    expect(importResponse.status(), await importResponse.text()).toBe(201);
    const imported = await importResponse.json();
    expect(imported.import_id).toBeTruthy();
    await expect(importDialog).toHaveCount(0);
    const notice = page.getByTestId('prewarehouse-import-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('导入完成：');
    const importNoticeText = (await notice.textContent()).replace(/\s+/g, ' ').trim();
    await expect(notice.getByTestId('prewarehouse-pools-link')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '待实收同名货池', exact: true })).toHaveCount(0);

    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/shipyard/prewarehouse/')) {
        observedRequests.push({
          method: request.method(),
          path: url.pathname,
          query: url.search,
        });
      }
    });

    await page.getByRole('link', { name: '前置仓清点', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/counting$/);
    const pageRoot = page.getByTestId('prewarehouse-counting-page');
    await expect(pageRoot.getByRole('heading', { name: '前置仓清点', exact: true }))
      .toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(0);
    await expect(pageRoot).not.toContainText('清单齐套');
    const progressRows = pageRoot.locator(
      '.prewarehouse-counting-progress-list .data-table tbody tr',
    );
    await expect(progressRows).toHaveCount(3);
    await expect(pageRoot.locator('.prewarehouse-counting-progress-list .data-table thead th'))
      .toHaveText([
        '送货单号',
        '船号',
        '状态',
        '图号组（已登记 / 未登记 / 共）',
        '无图号物资（已登记 / 未登记 / 共）',
        '物资行数',
        '操作',
      ]);
    const rowA = progressRows.filter({ hasText: noteA });
    const rowB = progressRows.filter({ hasText: noteB });
    const rowC = progressRows.filter({ hasText: noteC });
    await expect(rowA).toHaveCount(1);
    await expect(rowB).toHaveCount(1);
    await expect(rowC).toHaveCount(1);
    await expect(rowA).toContainText('未开始');
    await expect(rowC).toContainText('未开始');
    await expect(rowA.locator('td').nth(3)).toHaveText('0 / 1 / 1');
    await expect(rowA.locator('td').nth(4)).toHaveText('0 / 1 / 1');
    await expect(rowA.locator('td').nth(5)).toHaveText('4');
    await expect(rowB.locator('td').nth(3)).toHaveText('0 / 1 / 1');
    await expect(rowC.locator('td').nth(3)).toHaveText('0 / 1 / 1');
    await expect(rowC.locator('td').nth(4)).toHaveText('0 / 1 / 1');

    // NOT_STARTED now opens a B152 session through the page itself. It is the
    // single write request made by this read-only progress/detail UI.
    const uiOpenResponsePromise = page.waitForResponse((response) => (
      response.url().endsWith(`/api${SESSIONS_PATH}`)
      && response.request().method() === 'POST'
    ));
    await rowC.getByRole('button', { name: '开始清点', exact: true }).click();
    const uiOpenResponse = await uiOpenResponsePromise;
    expect(uiOpenResponse.status(), await uiOpenResponse.text()).toBe(201);
    const uiOpenBody = await uiOpenResponse.json();
    expect(uiOpenResponse.request().postDataJSON()).toEqual({
      warehouse_id: 1,
      delivery_note_no: noteC,
    });
    expect(uiOpenBody.reason).toBe('created');
    expect(uiOpenBody.session).toMatchObject({ status: 'OPEN', delivery_note_no: noteC });
    const sessionC = uiOpenBody.session.session_id;
    const dialogC = page.getByRole('dialog');
    await expect(dialogC.getByRole('heading', { name: `送货单清点详情 · ${noteC}` }))
      .toBeVisible();
    await expect(dialogC.getByTestId('prewarehouse-counting-unregistered-groups'))
      .toContainText('未登记组（2）');
    await expect(dialogC).not.toContainText('实收数量');
    await expect(dialogC.getByRole('img')).toHaveCount(0);
    expect(await expectNoWriteButtons(dialogC)).toBe(0);
    await dialogC.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(rowC).toContainText('登记中');

    const openA = await api.rawPost(SESSIONS_PATH, {
      warehouse_id: 1,
      delivery_note_no: noteA,
    }, `开单 ${noteA}`);
    expect(openA.status, openA.text).toBe(201);
    expect(openA.body.reason).toBe('created');
    const sessionA = openA.body.session.session_id;
    const openB = await api.rawPost(SESSIONS_PATH, {
      warehouse_id: 1,
      delivery_note_no: noteB,
    }, `开单 ${noteB}`);
    expect(openB.status, openB.text).toBe(201);
    const sessionB = openB.body.session.session_id;

    // No reload: the visible page's five-second poll discovers the OPEN rows.
    await expect(rowA).toContainText('登记中', { timeout: 15_000 });
    await expect(rowB).toContainText('登记中', { timeout: 15_000 });
    await expect(rowC).toContainText('登记中');
    await expect(rowA.locator('td').nth(3)).toHaveText('0 / 1 / 1');

    const drawingGroupA = openA.body.groups.find((group) => (
      group.group_kind === 'DRAWING'
      && group.drawing_no === drawingA
      && group.ship_no === shipA
    ));
    const manualGroupA = openA.body.groups.find((group) => (
      group.group_kind === 'MANUAL'
      && group.item_name === nameManualA
      && group.ship_no === shipA
    ));
    expect(drawingGroupA, '同单同船同图号多托盘/无托行应归为一组').toBeTruthy();
    expect(manualGroupA, '斜杠图号应进无图号物资组').toBeTruthy();
    expect(drawingGroupA.pallet_nos).toEqual([palletA1, palletA2]);
    expect(drawingGroupA.item_names).toEqual([nameA1, nameA2].sort());
    expect(drawingGroupA.line_count).toBe(3);
    expect(drawingGroupA.listed_quantity_total).toBe('15.0000');
    expect(drawingGroupA.lines).toHaveLength(3);
    for (const line of drawingGroupA.lines) {
      expect(line).not.toHaveProperty('actual_quantity');
      expect(line).not.toHaveProperty('actual_quantity_total');
    }
    expect(manualGroupA.lines).toHaveLength(1);
    expect(manualGroupA.lines.every((line) => !Object.hasOwn(line, 'actual_quantity'))).toBe(true);

    const uploadPhoto = async (sessionId, name, buffer, label) => {
      const upload = await api.rawUpload(
        `${SESSIONS_PATH}/${sessionId}/label-photos`,
        { file: fileFor(name, buffer) },
      );
      expect(upload.status, `${label}: ${upload.text}`).toBe(201);
      expect(upload.body.photo.file_name).toBe(name);
      expect(upload.body.photo.sha256).toMatch(/^[0-9a-f]{64}$/);
      return upload.body.photo.photo_id;
    };
    const drawingPhotoA1 = await uploadPhoto(sessionA, photoName1, labelBytes, '上传 A 吊牌原图 1');
    const drawingPhotoA2 = await uploadPhoto(sessionA, photoName2, labelBytes2, '上传 A 吊牌原图 2');
    const drawingPhotoB = await uploadPhoto(sessionB, photoNameB, photoBytesB, '上传 B 吊牌原图');

    const registeredA = await api.rawPost(
      `${SESSIONS_PATH}/${sessionA}/registrations`,
      {
        group_kind: 'DRAWING',
        ship_no: shipA,
        drawing_no: drawingA,
        actual_quantity: '12',
        actual_storage_location: locationA,
        label_photo_ids: [drawingPhotoA1, drawingPhotoA2],
      },
      `登记 A 图号组`,
    );
    expect(registeredA.status, registeredA.text).toBe(201);
    const registeredDrawingA = registeredA.body.groups.find((group) => (
      group.group_kind === 'DRAWING' && group.ship_no === shipA && group.drawing_no === drawingA
    ));
    expect(registeredDrawingA.registered).toBe(true);
    expect(registeredDrawingA.registration.actual_quantity).toBe('12.0000');
    expect(registeredDrawingA.registration.actual_storage_location).toBe(locationA);
    expect(registeredDrawingA.registration.label_photos.map((photo) => photo.file_name).sort())
      .toEqual([photoName1, photoName2].sort());
    expect(registeredDrawingA.lines.every((line) => !Object.hasOwn(line, 'actual_quantity'))).toBe(true);
    expect(registeredA.body.session).toMatchObject({
      drawing_registered: 1,
      drawing_unregistered: 0,
      drawing_total: 1,
      manual_registered: 0,
      manual_unregistered: 1,
      manual_total: 1,
    });

    // Registration appears via polling (no reload/manual click).
    await expect(rowA.locator('td').nth(3)).toHaveText('1 / 0 / 1', { timeout: 15_000 });
    await expect(rowA.locator('td').nth(4)).toHaveText('0 / 1 / 1');
    await expect(rowA.locator('td').nth(5)).toHaveText('4');
    await expect(rowB.locator('td').nth(3)).toHaveText('0 / 1 / 1');

    const notesBeforeRefresh = observedRequests.filter(({ path: requestPath, method }) => (
      method === 'GET' && requestPath === `/api${NOTES_PATH}`
    )).length;
    const refreshResponsePromise = page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api${NOTES_PATH}`
      && response.request().method() === 'GET'
    ));
    await pageRoot.getByRole('button', { name: '刷新', exact: true }).click();
    expect((await refreshResponsePromise).ok()).toBe(true);
    await expect.poll(() => observedRequests.filter(({ path: requestPath, method }) => (
      method === 'GET' && requestPath === `/api${NOTES_PATH}`
    )).length).toBeGreaterThan(notesBeforeRefresh);

    // Open A detail: group cards, multi-pallet, listing totals, group-level
    // registration and label metadata, with no per-item actual column.
    await rowA.getByRole('button', { name: '查看详情', exact: true }).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: `送货单清点详情 · ${noteA}` }))
      .toBeVisible();
    await expect(dialog.getByTestId('prewarehouse-counting-group')).toHaveCount(2);
    await expect(dialog.getByTestId('prewarehouse-counting-unregistered-groups'))
      .toContainText('未登记组（1）');
    await expect(dialog.getByTestId('prewarehouse-counting-registered-groups'))
      .toContainText('已登记组（1）');
    expect(await fieldValue(dialog, '图号组（已登记 / 未登记 / 共）')).toBe('1 / 0 / 1');
    expect(await fieldValue(dialog, '无图号物资（已登记 / 未登记 / 共）')).toBe('0 / 1 / 1');
    expect(await fieldValue(dialog, '物资行数')).toBe('4');
    expect(await fieldValue(dialog, '开单人')).toBe(registeredA.body.session.opened_by);
    await expect(dialog).not.toContainText(/POISON|undefined|null|NaN|二维码|解析/);
    await expect(dialog).not.toContainText(nameC);
    expect(await expectNoWriteButtons(dialog)).toBe(0);

    const registeredCard = dialog.locator(
      '[data-testid="prewarehouse-counting-group"][data-group-kind="DRAWING"][data-registered="true"]',
    );
    await expect(registeredCard).toHaveCount(1);
    await expect(registeredCard).toContainText(drawingA);
    await expect(registeredCard).toContainText(`${palletA1}、${palletA2}`);
    await expect(registeredCard).toContainText(nameA1);
    await expect(registeredCard).toContainText(nameA2);
    await expect(registeredCard).toContainText(`清单合计：${displayQuantity(drawingGroupA.listed_quantity_total)}`);
    const registration = registeredCard.getByTestId('prewarehouse-counting-registration');
    await expect(registration).toContainText('实收总数');
    await expect(registration).toContainText(displayQuantity(registeredDrawingA.registration.actual_quantity));
    await expect(registration).toContainText(locationA);
    await expect(registration).toContainText(registeredDrawingA.registration.recorded_by);
    await expect(registeredCard.getByTestId('prewarehouse-label-photo-item')).toHaveCount(2);
    await expect(registeredCard).toContainText(photoName1);
    await expect(registeredCard).toContainText(photoName2);
    const registeredLines = registeredCard.getByTestId('prewarehouse-counting-group-lines');
    await expect(registeredLines.locator('tbody tr')).toHaveCount(3);
    await expect(registeredLines.locator('thead th')).toHaveText([
      '图号', '物资名称', '托盘号', '托盘描述', '单位', '清单数量',
    ]);
    await expect(registeredLines).not.toContainText('实收数量');
    // The actual total is intentionally absent from the per-line table, but a
    // raw substring check also matches the timestamp inside generated pallet
    // numbers. Compare complete cell text instead.
    const lineCellTexts = (await registeredLines.locator('tbody td').allTextContents())
      .map((text) => text.trim());
    expect(lineCellTexts).not.toContain(displayQuantity(
      registeredDrawingA.registration.actual_quantity,
    ));

    const unregisteredCard = dialog.locator(
      '[data-testid="prewarehouse-counting-group"][data-group-kind="MANUAL"][data-registered="false"]',
    );
    await expect(unregisteredCard).toHaveCount(1);
    await expect(unregisteredCard).toContainText(nameManualA);
    await expect(unregisteredCard).toContainText(`托盘号：${palletM}`);
    await expect(unregisteredCard.getByTestId('prewarehouse-label-photos-empty'))
      .toHaveText('无吊牌照片');
    await expect(unregisteredCard.getByTestId('prewarehouse-counting-registration')).toHaveCount(0);

    // Snapshot the detail at both target widths before opening the nested
    // original-photo dialog.
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.modal');
      expect(layout.horizontalOverflow, `counting detail ${size.label}`).toBe(false);
      measurements.push({ viewport: size.label, surface: 'counting-detail', ...layout });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `156-counting-detail-${size.label}.png`),
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Instrument Blob URL lifecycle in the real browser.
    await page.evaluate(() => {
      window.__f156Urls = { created: [], revoked: [] };
      const originalCreate = URL.createObjectURL.bind(URL);
      const originalRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        const url = originalCreate(blob);
        window.__f156Urls.created.push(url);
        return url;
      };
      URL.revokeObjectURL = (url) => {
        window.__f156Urls.revoked.push(url);
        return originalRevoke(url);
      };
    });
    const photoResponsePromise = page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api${PHOTO_PATH}/${drawingPhotoA1}`
    ));
    await registeredCard.getByRole('button', {
      name: `查看吊牌原图 ${photoName1}`,
      exact: true,
    }).click();
    const photoResponse = await photoResponsePromise;
    expect(photoResponse.status(), await photoResponse.text()).toBe(200);
    expect(photoResponse.request().method()).toBe('GET');
    expect(photoResponse.headers()['content-type']).toContain('image/png');
    const photoDialog = page.getByRole('dialog', {
      name: `吊牌原图 · ${photoName1}`,
      exact: true,
    });
    await expect(photoDialog.getByRole('heading', { name: `吊牌原图 · ${photoName1}` }))
      .toBeVisible();
    const originalImage = photoDialog.locator('.prewarehouse-label-photo-original img');
    await expect(originalImage).toBeVisible();
    await expect(originalImage).toHaveAttribute('alt', `吊牌原图 ${photoName1}`);
    await expect.poll(async () => originalImage.evaluate((element) => ({
      src: element.src,
      width: element.naturalWidth,
      height: element.naturalHeight,
    }))).toEqual({ src: expect.stringMatching(/^blob:/), width: 1100, height: 900 });
    const photoSrc = await originalImage.getAttribute('src');
    expect(photoSrc).not.toContain('/api/');
    await expect(photoDialog).not.toContainText(/二维码|解析/);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, '156-label-photo-viewer-1440x900.png'),
    });
    const photoLayout = await layoutMetrics(page, '.modal');
    expect(photoLayout.horizontalOverflow, 'label photo viewer 1440x900').toBe(false);
    measurements.push({ viewport: '1440x900', surface: 'label-photo-viewer', ...photoLayout });

    await photoDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(photoDialog).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect.poll(async () => page.evaluate(() => ({
      created: window.__f156Urls.created.length,
      revoked: window.__f156Urls.revoked.length,
    }))).toEqual({ created: 1, revoked: 1 });
    await expect.poll(async () => page.evaluate(() => window.__f156Urls.revoked))
      .toContain(photoSrc);

    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Register + close B through the public API. The open A detail can be
    // refreshed by polling; then the B detail is locked and still read-only.
    const registeredB = await api.rawPost(
      `${SESSIONS_PATH}/${sessionB}/registrations`,
      {
        group_kind: 'DRAWING',
        ship_no: shipB,
        drawing_no: drawingB,
        actual_quantity: '6',
        actual_storage_location: locationB,
        label_photo_ids: [drawingPhotoB],
      },
      `登记 B 图号组`,
    );
    expect(registeredB.status, registeredB.text).toBe(201);
    const closedB = await api.rawPost(`${SESSIONS_PATH}/${sessionB}/close`, {}, `关闭 B`);
    expect(closedB.status, closedB.text).toBe(200);
    expect(closedB.body.reason).toBe('closed');
    expect(closedB.body.session.status).toBe('CLOSED');
    expect(closedB.body.session.closed_by).toBeTruthy();
    await expect(rowB).toContainText('已清点完毕', { timeout: 15_000 });
    await expect(rowB.locator('td').nth(3)).toHaveText('1 / 0 / 1');
    await expect(rowB.locator('td').nth(4)).toHaveText('0 / 0 / 0');
    await expect(rowB.locator('td').nth(5)).toHaveText('1');

    await rowB.getByRole('button', { name: '查看详情', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: `送货单清点详情 · ${noteB}` }))
      .toBeVisible();
    expect(await fieldValue(dialog, '状态')).toBe(STATUS_LABELS.CLOSED);
    expect(await fieldValue(dialog, '结束人')).toBe(closedB.body.session.closed_by);
    expect(await fieldValue(dialog, '结束时间')).not.toBe('—');
    await expect(dialog.getByRole('button', { name: `查看吊牌原图 ${photoNameB}` }))
      .toBeVisible();
    expect(await expectNoWriteButtons(dialog)).toBe(0);
    await expect(dialog).not.toContainText('实收数量');
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Final B152/B154 read-back and counting reconciliation.
    const notesResponse = await api.rawGet(`${NOTES_PATH}?warehouse_id=1`);
    expect(notesResponse.status, notesResponse.text).toBe(200);
    const noteRows = notesResponse.body.delivery_notes;
    const noteARead = noteRows.find((row) => row.delivery_note_no === noteA);
    const noteBRead = noteRows.find((row) => row.delivery_note_no === noteB);
    const noteCRead = noteRows.find((row) => row.delivery_note_no === noteC);
    expect(noteARead).toMatchObject({
      session_id: sessionA,
      status: 'OPEN',
      drawing_registered: 1,
      drawing_unregistered: 0,
      drawing_total: 1,
      manual_registered: 0,
      manual_unregistered: 1,
      manual_total: 1,
      line_total: 4,
    });
    expect(noteBRead).toMatchObject({
      session_id: sessionB,
      status: 'CLOSED',
      drawing_registered: 1,
      drawing_unregistered: 0,
      drawing_total: 1,
      manual_registered: 0,
      manual_unregistered: 0,
      manual_total: 0,
      line_total: 1,
    });
    expect(noteCRead).toMatchObject({
      session_id: sessionC,
      status: 'OPEN',
      drawing_registered: 0,
      drawing_unregistered: 1,
      drawing_total: 1,
      manual_registered: 0,
      manual_unregistered: 1,
      manual_total: 1,
      line_total: 2,
    });
    const detailA = await api.rawGet(`${SESSIONS_PATH}/${sessionA}`);
    const detailB = await api.rawGet(`${SESSIONS_PATH}/${sessionB}`);
    expect(detailA.body.session).toEqual(noteARead);
    expect(detailB.body.session).toEqual(noteBRead);
    const derivedA = detailA.body.groups.reduce((totals, group) => {
      const bucket = group.group_kind === 'DRAWING' ? 'drawing' : 'manual';
      totals[`${bucket}_total`] += 1;
      totals[`${bucket}_registered`] += group.registered ? 1 : 0;
      totals.line_total += group.line_count;
      return totals;
    }, {
      drawing_total: 0,
      drawing_registered: 0,
      manual_total: 0,
      manual_registered: 0,
      line_total: 0,
    });
    expect(derivedA).toMatchObject({
      drawing_total: noteARead.drawing_total,
      drawing_registered: noteARead.drawing_registered,
      manual_total: noteARead.manual_total,
      manual_registered: noteARead.manual_registered,
      line_total: noteARead.line_total,
    });
    const expectedListedUnits = detailA.body.groups
      .reduce((total, group) => total + decimalUnits(group.listed_quantity_total), 0n);
    expect(sumDecimal(detailA.body.groups.map((group) => group.listed_quantity_total)))
      .toBe(expectedListedUnits);
    expect(expectedListedUnits).toBe(190000n);
    const registeredGroupFromApi = detailA.body.groups.find((group) => group.registered);
    expect(displayQuantity(registeredGroupFromApi.registration.actual_quantity))
      .toBe(displayQuantity(registeredDrawingA.registration.actual_quantity));
    expect(registeredGroupFromApi.registration.label_photos.map((photo) => photo.photo_id).sort())
      .toEqual([drawingPhotoA1, drawingPhotoA2].sort());

    // Layout / screenshots for the list after real state transitions.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.content').evaluate((node) => { node.scrollTop = 0; });
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '[data-testid="prewarehouse-counting-page"]');
      expect(layout.horizontalOverflow, `counting list ${size.label}`).toBe(false);
      measurements.push({ viewport: size.label, surface: 'counting-list', ...layout });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `156-counting-list-${size.label}.png`),
      });
    }

    const countingRequests = observedRequests.filter(({ path: requestPath }) => (
      requestPath.startsWith('/api/shipyard/prewarehouse/')
    ));
    const allowedWrite = {
      method: 'POST',
      path: `/api${SESSIONS_PATH}`,
    };
    expect(countingRequests.filter(({ method }) => method !== 'GET')).toEqual([
      expect.objectContaining(allowedWrite),
    ]);
    expect(countingRequests.some(({ path: requestPath }) => requestPath.startsWith('/api/shipyard/prewarehouse/counting'))).toBe(false);
    expect(countingRequests.some(({ path: requestPath }) => /\/in-stock|\/pools|\/pallet-groups|\/receipts|\/exceptions/.test(requestPath))).toBe(false);
    expect(countingRequests.some(({ path: requestPath }) => /\/registrations|\/close|\/label-photos$/.test(requestPath))).toBe(false);
    const distinctPaths = [...new Set(countingRequests.map(({ path: requestPath }) => requestPath))].sort();
    expect(distinctPaths).toEqual([
      '/api/shipyard/prewarehouse/drawing-counting/delivery-notes',
      `/api/shipyard/prewarehouse/drawing-counting/label-photos/${drawingPhotoA1}`,
      `/api/shipyard/prewarehouse/drawing-counting/sessions`,
      `/api/shipyard/prewarehouse/drawing-counting/sessions/${sessionA}`,
      `/api/shipyard/prewarehouse/drawing-counting/sessions/${sessionB}`,
      `/api/shipyard/prewarehouse/drawing-counting/sessions/${sessionC}`,
    ].sort());
    expect(observedRequests.some(({ path: requestPath }) => requestPath.includes('/counting/'))).toBe(false);

    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '156-e2e-counting.json'),
      JSON.stringify({
        tag,
        import: {
          import_id: imported.import_id,
          source_file_name: imported.source_file_name,
          pallet_group_count: imported.pallet_group_count,
          item_count: imported.item_count,
          pool_count: imported.pool_count,
          pool_line_count: imported.pool_line_count,
        },
        notes: [noteARead, noteBRead, noteCRead],
        detailA: {
          session: detailA.body.session,
          groups: detailA.body.groups.map((group) => ({
            group_kind: group.group_kind,
            ship_no: group.ship_no,
            drawing_no: group.drawing_no,
            item_name: group.item_name,
            pallet_nos: group.pallet_nos,
            item_names: group.item_names,
            line_count: group.line_count,
            listed_quantity_total: group.listed_quantity_total,
            registered: group.registered,
            registration: group.registration || null,
            lines: group.lines.map((line) => ({
              line_kind: line.line_kind,
              line_id: line.line_id,
              import_id: line.import_id,
              source_row_no: line.source_row_no,
              pallet_no: line.pallet_no,
              pallet_description: line.pallet_description,
              drawing_no: line.drawing_no,
              item_name: line.item_name,
              unit: line.unit,
              listed_quantity: line.listed_quantity,
              delivery_note_no: line.delivery_note_no,
              has_actual_quantity: Object.hasOwn(line, 'actual_quantity'),
            })),
          })),
        },
        detailB: {
          session: detailB.body.session,
          groups: detailB.body.groups.map((group) => ({
            group_kind: group.group_kind,
            registered: group.registered,
            registration: group.registration || null,
          })),
        },
        reconciliation: {
          derivedA,
          listed_quantity_total_units: sumDecimal(
            detailA.body.groups.map((group) => group.listed_quantity_total),
          ).toString(),
          every_line_has_no_actual_quantity: detailA.body.groups.every((group) => (
            group.lines.every((line) => !Object.hasOwn(line, 'actual_quantity'))
          )),
          page_detail_matched_api: true,
          page_status_matched_api: true,
        },
        ui: {
          importNotice: importNoticeText,
          photoNaturalSize: { width: 1100, height: 900 },
          blobUrlLifecycle: await page.evaluate(() => window.__f156Urls),
          methods: countingRequests.reduce((counts, request) => {
            counts[request.method] = (counts[request.method] || 0) + 1;
            return counts;
          }, {}),
          distinctPaths,
        },
        pageRequests: countingRequests.map(({ method, path: requestPath }) => ({
          method,
          path: requestPath,
        })),
        layoutMeasurements: measurements,
      }, null, 2),
    );
  } finally {
    await api.dispose();
  }
});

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

// F156: seed two imports for one drawing group plus a manual group and a
// legacy receipt through the real APIs, then exercise the readonly B153 admin
// page including the authenticated B154 original-photo viewer.
test.setTimeout(240_000);

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/156',
);
const OBJECTS_PATH = '/shipyard/prewarehouse/in-stock-objects';
const LOCATIONS_PATH = '/shipyard/prewarehouse/in-stock-locations';
const UNUSED_LABEL_PHOTO_PATH = '/shipyard/prewarehouse/drawing-counting/label-photos';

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

function expectNoWriteButtons(dialog) {
  return dialog.getByRole('button', {
    name: /编辑|删除|登记|结束|提交|保存|出库|移库|改绑|上传|照|出库/,
  }).count();
}

function objectFile(name, buffer) {
  return { name, mimeType: PNG_MIME, buffer };
}

test('F156 在库适配：真实图号组/无图号组/旧 receipt，多来源筛选、卡片列表对账与鉴权原图', async ({ page }) => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const api = await createApi('manager');
  const observedRequests = [];
  const measurements = [];
  try {
    await loginAs(page, 'manager');
    await page.setViewportSize({ width: 1440, height: 900 });

    const tag = uniqueTag('f156l');
    const upperTag = tag.toUpperCase();
    const shipA = `H-156-L-${upperTag}`;
    const shipL = `H-156-LG-${upperTag}`;
    const palletA1 = `P-156-LA1-${upperTag}`;
    const palletA2 = `P-156-LA2-${upperTag}`;
    const palletA3 = `P-156-LA3-${upperTag}`;
    const palletM = `P-156-LM-${upperTag}`;
    const palletLegacy = `P-156-LL-${upperTag}`;
    const drawingA = `D-156-LA-${upperTag}`;
    const drawingLegacy1 = `D-156-LL1-${upperTag}`;
    const drawingLegacy2 = `D-156-LL2-${upperTag}`;
    const name1 = `图号物资甲-${tag}`;
    const name2 = `图号物资乙-${tag}`;
    const name3 = `图号物资丙-${tag}`;
    const nameManual = `无图号手工物资-${tag}`;
    const nameLegacy1 = `旧收货物资甲-${tag}`;
    const nameLegacy2 = `旧收货物资乙-${tag}`;
    const noteA = `DN-156-LA-${upperTag}`;
    const noteLegacy = `DN-156-LL-${upperTag}`;
    const locationA = `LOC-156-LA-${upperTag}`;
    const locationB = `LOC-156-LB-${upperTag}`;
    const locationLegacy = `LOC-156-LL-${upperTag}`;
    const fileName1 = `F156在库来源甲-${tag}.xlsx`;
    const fileName2 = `F156在库来源乙-${tag}.xlsx`;
    const photoName1 = `在库吊牌甲-${tag}.png`;
    const photoName2 = `在库吊牌乙-${tag}.png`;
    const labelBytes1 = readFixture(FIXTURES.labelImage);
    const labelBytes2 = Buffer.concat([labelBytes1, Buffer.from('\nF156-stock-photo', 'utf8')]);
    const headers = [
      '工程号（船号）', '托盘号', '托盘描述', '图号', '物资名称', '单位', '重量(kg)',
      '到货数量', '送货单号', 'PO号', 'PO行号', '改单号', '供应商', '收货日期',
      '存放位置', '备注',
    ];
    const row = (
      shipNo,
      palletNo,
      description,
      drawingNo,
      itemName,
      quantity,
      deliveryNoteNo,
      suffix,
      index,
    ) => [
      shipNo, palletNo, description, drawingNo, itemName, '件', quantity, quantity,
      deliveryNoteNo, `PO-156L-${upperTag}-${suffix}`, String(index),
      `CO-156L-${upperTag}-${suffix}`, `供应商-${tag}`, '2026-12-26', `EXCEL-SRC-${tag}`, `备注-${suffix}`,
    ];
    const rows1 = [
      headers,
      row(shipA, palletA1, `托盘描述一-${tag}`, drawingA, name1, 5, noteA, 'A1', 1),
      row(shipA, palletA2, `托盘描述二-${tag}`, drawingA, name2, 8, noteA, 'A2', 2),
      row(shipA, '/', `无托规格-${tag}`, drawingA, name1, 2, noteA, 'A3', 3),
      row(shipL, palletLegacy, `旧托盘描述-${tag}`, drawingLegacy1, nameLegacy1, 3.5, noteLegacy, 'L1', 4),
      row(shipL, palletLegacy, `旧托盘描述-${tag}`, drawingLegacy2, nameLegacy2, 2, noteLegacy, 'L2', 5),
    ];
    const rows2 = [
      headers,
      row(shipA, palletA3, `托盘描述三-${tag}`, drawingA, name3, 4, noteA, 'A4', 1),
      row(shipA, palletM, `手工托盘描述-${tag}`, '/', nameManual, 6, noteA, 'AM', 2),
    ];
    const rawUploadXlsx = (name, rows, sheet) => api.rawUpload('/shipyard/prewarehouse/imports', {
      warehouse_id: '1',
      file: {
        name,
        mimeType: XLSX_MIME,
        buffer: buildInboundXlsx(rows, sheet),
      },
    });
    const imported1 = await rawUploadXlsx(fileName1, rows1, '清点来源甲');
    expect(imported1.status, imported1.text).toBe(201);
    const imported2 = await rawUploadXlsx(fileName2, rows2, '清点来源乙');
    expect(imported2.status, imported2.text).toBe(201);
    expect(imported1.body.import_id).toBeTruthy();
    expect(imported2.body.import_id).toBeTruthy();
    expect(imported1.body.import_id).not.toBe(imported2.body.import_id);

    const open = await api.rawPost('/shipyard/prewarehouse/drawing-counting/sessions', {
      warehouse_id: 1,
      delivery_note_no: noteA,
    }, `开单 ${noteA}`);
    expect(open.status, open.text).toBe(201);
    const sessionId = open.body.session.session_id;
    const drawingGroup = open.body.groups.find((group) => (
      group.group_kind === 'DRAWING' && group.drawing_no === drawingA && group.ship_no === shipA
    ));
    const manualGroup = open.body.groups.find((group) => (
      group.group_kind === 'MANUAL' && group.item_name === nameManual && group.ship_no === shipA
    ));
    expect(drawingGroup, '两次导入的同图号行应在同一个图号组').toBeTruthy();
    expect(manualGroup, '斜杠图号应归无图号物资组').toBeTruthy();
    expect(drawingGroup.pallet_nos).toEqual([palletA1, palletA2, palletA3]);
    expect(drawingGroup.item_names.slice().sort()).toEqual([name1, name2, name3].sort());
    expect(drawingGroup.line_count).toBe(4);
    expect(drawingGroup.listed_quantity_total).toBe('19.0000');
    expect(Array.from(new Set(drawingGroup.lines.map((line) => line.import_id))).sort())
      .toEqual([imported1.body.import_id, imported2.body.import_id].sort());
    expect(manualGroup.pallet_nos).toEqual([palletM]);
    expect(manualGroup.lines).toHaveLength(1);
    expect(manualGroup.lines[0].import_id).toBe(imported2.body.import_id);

    const uploadPhoto = async (name, buffer) => {
      const uploaded = await api.rawUpload(
        `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/label-photos`,
        { file: objectFile(name, buffer) },
      );
      expect(uploaded.status, uploaded.text).toBe(201);
      return uploaded.body.photo.photo_id;
    };
    const photoId1 = await uploadPhoto(photoName1, labelBytes1);
    const photoId2 = await uploadPhoto(photoName2, labelBytes2);
    const registeredDrawing = await api.rawPost(
      `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/registrations`,
      {
        group_kind: 'DRAWING',
        ship_no: shipA,
        drawing_no: drawingA,
        actual_quantity: '12.5',
        actual_storage_location: locationA,
        label_photo_ids: [photoId1, photoId2],
      },
      `登记图号组 ${drawingA}`,
    );
    expect(registeredDrawing.status, registeredDrawing.text).toBe(201);
    const registeredDrawingGroup = registeredDrawing.body.groups.find((group) => (
      group.group_kind === 'DRAWING' && group.drawing_no === drawingA
    ));
    expect(registeredDrawingGroup.registration).toMatchObject({
      actual_quantity: '12.5000',
      actual_storage_location: locationA,
    });
    expect(registeredDrawingGroup.registration.label_photos.map((photo) => photo.file_name).sort())
      .toEqual([photoName1, photoName2].sort());
    const registeredManual = await api.rawPost(
      `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/registrations`,
      {
        group_kind: 'MANUAL',
        ship_no: shipA,
        item_name: nameManual,
        actual_quantity: '4',
        actual_storage_location: locationB,
      },
      `登记无图号组 ${nameManual}`,
    );
    expect(registeredManual.status, registeredManual.text).toBe(201);
    const registeredManualGroup = registeredManual.body.groups.find((group) => (
      group.group_kind === 'MANUAL' && group.item_name === nameManual
    ));
    expect(registeredManualGroup.registration.actual_quantity).toBe('4.0000');
    expect(registeredManualGroup.registration.label_photos).toEqual([]);
    const closed = await api.rawPost(
      `/shipyard/prewarehouse/drawing-counting/sessions/${sessionId}/close`,
      {},
      '关闭图号组会话',
    );
    expect(closed.status, closed.text).toBe(200);
    expect(closed.body.session.status).toBe('CLOSED');

    // Legacy receipt on a pallet that is not covered by any drawing snapshot.
    const groupsResponse = await api.rawGet(
      '/shipyard/prewarehouse/pallet-groups?warehouse_id=1&limit=200&offset=0',
    );
    expect(groupsResponse.status, groupsResponse.text).toBe(200);
    const legacyGroup = (groupsResponse.body.pallet_groups || [])
      .find((group) => group.pallet_no === palletLegacy);
    expect(legacyGroup, '应能回读到未走图号清点的旧托盘组').toBeTruthy();
    const legacyGroupDetail = await api.rawGet(
      `/shipyard/prewarehouse/pallet-groups/${legacyGroup.group_id}`,
    );
    expect(legacyGroupDetail.status, legacyGroupDetail.text).toBe(200);
    const legacyItems = legacyGroupDetail.body.items || [];
    expect(legacyItems).toHaveLength(2);
    const legacyReceipt = await api.rawPost(
      `/shipyard/prewarehouse/pallet-groups/${legacyGroup.group_id}/receipts`,
      {
        actual_storage_location: locationLegacy,
        note: `F156 legacy ${tag}`,
        items: legacyItems.map((item) => ({
          item_id: item.item_id,
          actual_quantity: item.drawing_no === drawingLegacy1 ? '3.5' : '2',
        })),
      },
      '旧托盘组实收',
    );
    expect(legacyReceipt.status, legacyReceipt.text).toBe(201);

    const objectsResponse = await api.rawGet(`${OBJECTS_PATH}?warehouse_id=1&limit=200&offset=0`);
    expect(objectsResponse.status, objectsResponse.text).toBe(200);
    const unfilteredObjects = objectsResponse.body.objects || [];
    const objectDrawing = unfilteredObjects.find((object) => (
      object.source_kind === 'DRAWING_COUNT'
      && object.object_type === 'DRAWING_GROUP'
      && object.ship_no === shipA
      && object.drawing_no === drawingA
    ));
    const objectManual = unfilteredObjects.find((object) => (
      object.source_kind === 'DRAWING_COUNT'
      && object.object_type === 'MANUAL_GROUP'
      && object.ship_no === shipA
      && object.item_name === nameManual
    ));
    const objectLegacy = unfilteredObjects.find((object) => (
      object.source_kind === 'LEGACY_RECEIPT'
      && object.object_type === 'PALLET_GROUP'
      && object.ship_no === shipL
      && object.pallet_no === palletLegacy
    ));
    expect(objectDrawing, '图号组登记后应立即在库').toBeTruthy();
    expect(objectManual, '无图号组登记后应立即在库').toBeTruthy();
    expect(objectLegacy, '未被图号快照覆盖的旧 receipt 应保留在库').toBeTruthy();
    expect(objectDrawing).toMatchObject({
      has_pallet: true,
      actual_storage_location: locationA,
      item_count: 4,
      actual_quantity_total: '12.5000',
    });
    expect(objectDrawing.pallet_nos).toEqual([palletA1, palletA2, palletA3]);
    expect(objectDrawing.import_ids.slice().sort())
      .toEqual([imported1.body.import_id, imported2.body.import_id].sort());
    expect(objectDrawing.sources.map((source) => source.source_file_name).sort())
      .toEqual([fileName1, fileName2].sort());
    expect(objectManual).toMatchObject({
      item_name: nameManual,
      has_pallet: true,
      actual_storage_location: locationB,
      item_count: 1,
      actual_quantity_total: '4.0000',
    });
    expect(objectManual.pallet_nos).toEqual([palletM]);
    expect(objectLegacy).toMatchObject({
      has_pallet: true,
      actual_storage_location: locationLegacy,
      item_count: 2,
      actual_quantity_total: '5.5000',
    });
    expect(objectLegacy.pallet_no).toBe(palletLegacy);
    expect(objectLegacy.pallet_nos).toEqual([palletLegacy]);

    const drawingDetail = await api.rawGet(
      `${OBJECTS_PATH}/${encodeURIComponent(objectDrawing.object_id)}`,
    );
    const manualDetail = await api.rawGet(
      `${OBJECTS_PATH}/${encodeURIComponent(objectManual.object_id)}`,
    );
    const legacyDetail = await api.rawGet(
      `${OBJECTS_PATH}/${encodeURIComponent(objectLegacy.object_id)}`,
    );
    expect(drawingDetail.status, drawingDetail.text).toBe(200);
    expect(manualDetail.status, manualDetail.text).toBe(200);
    expect(legacyDetail.status, legacyDetail.text).toBe(200);
    expect(drawingDetail.body.receipt).toBeNull();
    expect(drawingDetail.body.registration.actual_quantity).toBe('12.5000');
    expect(drawingDetail.body.registration.actual_storage_location).toBe(locationA);
    expect(drawingDetail.body.registration.label_photos.map((photo) => photo.file_name).sort())
      .toEqual([photoName1, photoName2].sort());
    expect(drawingDetail.body.items).toHaveLength(4);
    expect(drawingDetail.body.items.every((item) => !Object.hasOwn(item, 'actual_quantity'))).toBe(true);
    expect(drawingDetail.body.sources.map((source) => source.source_file_name).sort())
      .toEqual([fileName1, fileName2].sort());
    expect(manualDetail.body.items.every((item) => !Object.hasOwn(item, 'actual_quantity'))).toBe(true);
    expect(legacyDetail.body.registration).toBeNull();
    expect(legacyDetail.body.receipt).toBeTruthy();
    expect(legacyDetail.body.items).toHaveLength(2);
    expect(legacyDetail.body.items.every((item) => Object.hasOwn(item, 'actual_quantity'))).toBe(true);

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
    await page.getByRole('link', { name: '在库状态', exact: true }).click();
    await expect(page).toHaveURL(/\/shipyard-prewarehouse\/locations$/);
    const pageRoot = page.getByTestId('prewarehouse-locations-page');
    await expect(pageRoot.getByRole('heading', { name: '在库状态', exact: true })).toBeVisible();
    await expect(page.getByTestId('prewarehouse-location-grid')).toBeVisible();
    const listRows = pageRoot.locator('.prewarehouse-instock-list .data-table tbody tr');
    await expect(listRows.first()).toBeVisible();
    await expect(listRows).toHaveCount(Math.min(unfilteredObjects.length, 50));
    const initialList = await api.rawGet(`${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`);
    expect(initialList.body.total).toBe(unfilteredObjects.length);

    await expect(pageRoot.locator('.prewarehouse-instock-list .data-table thead th')).toHaveText([
      '工程号（船号）',
      '图号 / 物资名称',
      '托盘号（多托全部显示）',
      '当前实际库位',
      '物资摘要',
      '来源行数',
      '实收数量合计',
    ]);

    // Isolate this test's unique tag with the keyword filter.
    await pageRoot.getByLabel('关键词').fill(upperTag);
    await pageRoot.getByRole('button', { name: '筛选', exact: true }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe(upperTag);
    await expect.poll(async () => listRows.count()).toBe(3);
    const qObjects = await api.rawGet(
      `${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0&q=${encodeURIComponent(upperTag)}`,
    );
    expect(qObjects.body.total).toBe(3);
    const qLocations = await api.rawGet(
      `${LOCATIONS_PATH}?warehouse_id=1&q=${encodeURIComponent(upperTag)}`,
    );
    expect(qLocations.body.total).toBe(3);
    await expect(pageRoot.getByTestId('prewarehouse-location-card')).toHaveCount(3);
    const drawingRow = listRows.filter({ hasText: drawingA });
    const manualRow = listRows.filter({ hasText: nameManual });
    const legacyRow = listRows.filter({ hasText: palletLegacy });
    await expect(drawingRow).toHaveCount(1);
    await expect(manualRow).toHaveCount(1);
    await expect(legacyRow).toHaveCount(1);
    await expect(drawingRow).toContainText(shipA);
    await expect(drawingRow).toContainText(drawingA);
    await expect(drawingRow).toContainText(`${palletA1}、${palletA2}、${palletA3}`);
    await expect(drawingRow).toContainText(locationA);
    await expect(drawingRow).toContainText(objectDrawing.item_names.join('、'));
    await expect(drawingRow).toContainText('4');
    await expect(drawingRow).toContainText('12.5');
    await expect(manualRow).toContainText(nameManual);
    await expect(manualRow).toContainText(palletM);
    await expect(manualRow).toContainText('4');
    await expect(legacyRow).toContainText(palletLegacy);
    await expect(legacyRow).toContainText(nameLegacy1);
    await expect(legacyRow).toContainText(nameLegacy2);
    await expect(legacyRow).toContainText('5.5');
    await expect(drawingRow.getByRole('button', { name: '查看详情', exact: true })).toBeVisible();

    for (const wanted of [locationA, locationB, locationLegacy]) {
      const bucket = qLocations.body.locations.find((item) => (
        item.actual_storage_location === wanted
      ));
      expect(bucket, `API location bucket ${wanted}`).toBeTruthy();
      const card = pageRoot.getByTestId('prewarehouse-location-card').filter({ hasText: wanted });
      await expect(card).toContainText(
        `${bucket.object_count} 个对象 · ${bucket.item_count} 条来源行`,
      );
      await expect(card).toContainText(
        `实收数量合计 ${displayQuantity(bucket.actual_quantity_total)}`,
      );
    }

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      await scrollContentTo(page, '.prewarehouse-instock-list');
      const layout = await layoutMetrics(page, '[data-testid="prewarehouse-locations-page"]');
      expect(layout.horizontalOverflow, `in-stock list ${size.label}`).toBe(false);
      measurements.push({ viewport: size.label, surface: 'in-stock-list', ...layout });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `156-locations-list-${size.label}.png`),
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.content').evaluate((node) => { node.scrollTop = 0; });

    // Import options are built from import_ids/sources: the multi-source
    // object must remain when filtering on its second source.
    const importOption2 = page.getByTestId('prewarehouse-import-option')
      .filter({ hasText: fileName2 });
    await expect(importOption2).toHaveCount(1);
    await expect(page.getByTestId('prewarehouse-import-option').filter({ hasText: fileName1 }))
      .toHaveCount(1);
    await importOption2.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('import_id'))
      .toBe(imported2.body.import_id);
    const filteredObjects = await api.rawGet(
      `${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`
      + `&q=${encodeURIComponent(upperTag)}&import_id=${imported2.body.import_id}`,
    );
    expect(filteredObjects.body.total).toBe(2);
    await expect.poll(async () => listRows.count()).toBe(2);
    await expect(drawingRow).toHaveCount(1);
    await expect(manualRow).toHaveCount(1);
    await expect(legacyRow).toHaveCount(0);
    await expect(importOption2).toHaveAttribute('aria-pressed', 'true');
    await expect(pageRoot.getByTestId('prewarehouse-import-option').filter({ hasText: fileName1 }))
      .toHaveAttribute('aria-pressed', 'false');

    // New DRAWING_GROUP detail: group snapshot columns, no per-line actual.
    await drawingRow.getByRole('button', { name: '查看详情', exact: true }).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: '在库对象详情', exact: true }))
      .toBeVisible();
    await expect(dialog.getByText('清点登记信息')).toBeVisible();
    expect(await fieldValue(dialog, '对象类型')).toBe('图号组');
    expect(await fieldValue(dialog, '图号')).toBe(drawingA);
    expect(await fieldValue(dialog, '托盘号')).toBe(`${palletA1}、${palletA2}、${palletA3}`);
    expect(await fieldValue(dialog, '是否有托盘')).toBe('有托盘');
    expect(await fieldValue(dialog, '送货单号')).toBe(noteA);
    expect(await fieldValue(dialog, '物资摘要')).toBe(objectDrawing.item_names.join('、'));
    expect(await fieldValue(dialog, '来源行数')).toBe('4');
    expect(await fieldValue(dialog, '实收数量合计')).toBe('12.5');
    expect(await fieldValue(dialog, '实收总数')).toBe('12.5');
    expect(await fieldValue(dialog, '当前实际库位')).toBe(locationA);
    expect(await fieldValue(dialog, '登记人')).toBe(registeredDrawingGroup.registration.recorded_by);
    expect(await fieldValue(dialog, '登记时间')).not.toBe('—');
    const sourceList = dialog.getByTestId('prewarehouse-instock-source-list');
    await expect(sourceList).toContainText(fileName1);
    await expect(sourceList).toContainText(fileName2);
    await expect(sourceList).toContainText('清点来源甲');
    await expect(sourceList).toContainText('清点来源乙');
    const countItemsTable = dialog.getByTestId('prewarehouse-instock-count-items-table');
    await expect(countItemsTable.locator('thead th')).toHaveText([
      '图号', '物资名称', '托盘号', '托盘描述', '单位', '清单数量', '送货单号', '来源',
    ]);
    await expect(countItemsTable.locator('tbody tr')).toHaveCount(4);
    await expect(countItemsTable).not.toContainText('实收数量');
    await expect(countItemsTable).not.toContainText('12.5');
    for (const item of drawingDetail.body.items) {
      await expect(countItemsTable).toContainText(item.item_name);
      await expect(countItemsTable).toContainText(displayQuantity(item.listed_quantity));
      await expect(countItemsTable).toContainText(item.delivery_note_no);
    }
    await expect(dialog).not.toContainText(/二维码|解析/);
    await expect(dialog.getByTestId('prewarehouse-label-photo-item')).toHaveCount(2);
    expect(await expectNoWriteButtons(dialog)).toBe(0);

    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.modal');
      expect(layout.horizontalOverflow, `in-stock drawing detail ${size.label}`).toBe(false);
      measurements.push({ viewport: size.label, surface: 'in-stock-drawing-detail', ...layout });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `156-locations-drawing-detail-${size.label}.png`),
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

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
    const firstPhoto = drawingDetail.body.registration.label_photos[0];
    const photoResponsePromise = page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api${UNUSED_LABEL_PHOTO_PATH}/${firstPhoto.photo_id}`
    ));
    await dialog.getByRole('button', {
      name: `查看吊牌原图 ${firstPhoto.file_name}`,
      exact: true,
    }).click();
    const photoResponse = await photoResponsePromise;
    expect(photoResponse.status(), await photoResponse.text()).toBe(200);
    expect(photoResponse.request().method()).toBe('GET');
    expect(photoResponse.headers()['content-type']).toContain('image/png');
    const photoDialog = page.getByRole('dialog', {
      name: `吊牌原图 · ${firstPhoto.file_name}`,
      exact: true,
    });
    await expect(photoDialog.getByRole('heading', { name: `吊牌原图 · ${firstPhoto.file_name}` }))
      .toBeVisible();
    const originalImage = photoDialog.locator('.prewarehouse-label-photo-original img');
    await expect.poll(async () => originalImage.evaluate((element) => ({
      src: element.src,
      width: element.naturalWidth,
      height: element.naturalHeight,
    }))).toEqual({ src: expect.stringMatching(/^blob:/), width: 1100, height: 900 });
    const photoSrc = await originalImage.getAttribute('src');
    expect(photoSrc).not.toContain('/api/');
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, '156-locations-photo-viewer-1440x900.png'),
    });
    const photoLayout = await layoutMetrics(page, '.modal');
    expect(photoLayout.horizontalOverflow, 'in-stock photo viewer 1440x900').toBe(false);
    measurements.push({ viewport: '1440x900', surface: 'in-stock-photo-viewer', ...photoLayout });
    await photoDialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(photoDialog).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect.poll(async () => page.evaluate(() => window.__f156Urls))
      .toEqual({ created: [photoSrc], revoked: [photoSrc] });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // MANUAL_GROUP is a first-class in-stock object with group-level actual.
    await manualRow.getByRole('button', { name: '查看详情', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: '在库对象详情', exact: true }))
      .toBeVisible();
    await expect(dialog.getByText('清点登记信息')).toBeVisible();
    expect(await fieldValue(dialog, '对象类型')).toBe('无图号物资');
    expect(await fieldValue(dialog, '物资名称')).toBe(nameManual);
    expect(await fieldValue(dialog, '物资摘要')).toBe(nameManual);
    expect(await fieldValue(dialog, '托盘号')).toBe(palletM);
    expect(await fieldValue(dialog, '实收总数')).toBe(displayQuantity(
      registeredManualGroup.registration.actual_quantity,
    ));
    expect(await fieldValue(dialog, '登记人')).toBe(registeredManualGroup.registration.recorded_by);
    await expect(dialog.getByTestId('prewarehouse-label-photos-empty'))
      .toHaveText('无吊牌照片');
    const manualTable = dialog.getByTestId('prewarehouse-instock-count-items-table');
    await expect(manualTable.locator('thead th')).toHaveText([
      '图号', '物资名称', '托盘号', '托盘描述', '单位', '清单数量', '送货单号', '来源',
    ]);
    await expect(manualTable.locator('tbody tr')).toHaveCount(1);
    await expect(manualTable).toContainText(nameManual);
    await expect(manualTable).toContainText(displayQuantity(manualDetail.body.items[0].listed_quantity));
    await expect(manualTable).not.toContainText('实收数量');
    expect(await expectNoWriteButtons(dialog)).toBe(0);
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.modal');
      expect(layout.horizontalOverflow, `in-stock manual detail ${size.label}`).toBe(false);
      measurements.push({ viewport: size.label, surface: 'in-stock-manual-detail', ...layout });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Clear source/keyword filters, then click one location card. Card
    // selection changes only the list request, never the location summary.
    await pageRoot.locator('.prewarehouse-instock-search')
      .getByRole('button', { name: '清除全部筛选', exact: true }).click();
    await expect.poll(() => new URL(page.url()).search).toBe('');
    await pageRoot.getByLabel('关键词').fill(upperTag);
    await pageRoot.getByRole('button', { name: '筛选', exact: true }).click();
    await expect.poll(async () => listRows.count()).toBe(3);
    await expect(pageRoot.getByTestId('prewarehouse-location-card')).toHaveCount(3);
    await expect(pageRoot.getByText('正在加载库位情况…')).toHaveCount(0);
    const summaryCallsBeforeLocation = observedRequests.filter(({ path: requestPath }) => (
      requestPath === `/api${LOCATIONS_PATH}`
    )).length;
    const locationCardA = pageRoot.getByTestId('prewarehouse-location-card')
      .filter({ hasText: locationA });
    await locationCardA.click();
    await expect.poll(() => new URL(page.url()).searchParams.getAll('actual_storage_location'))
      .toEqual([locationA]);
    await expect.poll(async () => listRows.count()).toBe(1);
    await expect(drawingRow).toHaveCount(1);
    await expect(manualRow).toHaveCount(0);
    await expect(legacyRow).toHaveCount(0);
    await expect(locationCardA).toHaveAttribute('aria-pressed', 'true');
    const locationFiltered = await api.rawGet(
      `${OBJECTS_PATH}?warehouse_id=1&limit=50&offset=0`
      + `&q=${encodeURIComponent(upperTag)}&actual_storage_location=${encodeURIComponent(locationA)}`,
    );
    expect(locationFiltered.body.total).toBe(1);
    expect(observedRequests.filter(({ path: requestPath }) => (
      requestPath === `/api${LOCATIONS_PATH}`
    )).length).toBe(summaryCallsBeforeLocation);
    await locationCardA.click();
    await expect.poll(() => new URL(page.url()).searchParams.getAll('actual_storage_location'))
      .toEqual([]);
    await expect.poll(async () => listRows.count()).toBe(3);

    // Legacy receipt detail keeps its source compatibility field and actuals.
    await legacyRow.getByRole('button', { name: '查看详情', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: '在库对象详情', exact: true }))
      .toBeVisible();
    await expect(dialog.getByText('实收信息')).toBeVisible();
    expect(await fieldValue(dialog, '对象类型')).toBe('托盘组');
    expect(await fieldValue(dialog, '托盘号')).toBe(palletLegacy);
    expect(await fieldValue(dialog, '实收人')).toBe(legacyDetail.body.receipt.received_by);
    expect(await fieldValue(dialog, '实收时间')).not.toBe('—');
    expect(await fieldValue(dialog, '备注')).toBe(`F156 legacy ${tag}`);
    expect(await fieldValue(dialog, '来源文件')).toBe(fileName1);
    expect(await fieldValue(dialog, '导入人')).not.toBe('—');
    expect(await fieldValue(dialog, '导入时间')).not.toBe('—');
    await expect(dialog.getByText('清点登记信息')).toHaveCount(0);
    await expect(dialog.getByTestId('prewarehouse-label-photos')).toHaveCount(0);
    await expect(dialog.getByTestId('prewarehouse-instock-count-items-table')).toHaveCount(0);
    const legacyTable = dialog.getByTestId('prewarehouse-instock-items-table');
    await expect(legacyTable.locator('thead th')).toHaveText([
      '图号', '物资名称', '单位', '实收数量', '送货单号', 'PO号 / PO行号',
      '改单号', '供应商', '收货日期', '备注',
    ]);
    await expect(legacyTable.locator('tbody tr')).toHaveCount(2);
    for (const item of legacyDetail.body.items) {
      await expect(legacyTable).toContainText(item.item_name);
      await expect(legacyTable).toContainText(displayQuantity(item.actual_quantity));
      await expect(legacyTable).toContainText(item.delivery_note_no);
    }
    await expect(legacyTable).toContainText('旧收货物资');
    await expect(dialog).not.toContainText(/二维码|解析/);
    expect(await expectNoWriteButtons(dialog)).toBe(0);
    for (const size of [
      { label: '1440x900', width: 1440, height: 900 },
      { label: '1280x800', width: 1280, height: 800 },
    ]) {
      await page.setViewportSize({ width: size.width, height: size.height });
      const layout = await layoutMetrics(page, '.modal');
      expect(layout.horizontalOverflow, `in-stock legacy detail ${size.label}`).toBe(false);
      measurements.push({ viewport: size.label, surface: 'in-stock-legacy-detail', ...layout });
      await page.screenshot({
        path: path.join(EVIDENCE_DIR, `156-locations-legacy-detail-${size.label}.png`),
      });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Final request audit: every browser request is a GET; only the two B153
    // read views and the B154 photo route are used, with no legacy write page
    // or old counting endpoint involved.
    expect(observedRequests.every(({ method }) => method === 'GET')).toBe(true);
    const distinctPaths = [...new Set(observedRequests.map(({ path: requestPath }) => requestPath))].sort();
    expect(distinctPaths).toEqual([
      `/api${LOCATIONS_PATH}`,
      `/api${OBJECTS_PATH}`,
      `/api${OBJECTS_PATH}/${encodeURIComponent(objectDrawing.object_id)}`,
      `/api${OBJECTS_PATH}/${encodeURIComponent(objectManual.object_id)}`,
      `/api${OBJECTS_PATH}/${encodeURIComponent(objectLegacy.object_id)}`,
      `/api${UNUSED_LABEL_PHOTO_PATH}/${firstPhoto.photo_id}`,
    ].sort());
    expect(observedRequests.some(({ path: requestPath }) => (
      requestPath.includes('/shipyard/prewarehouse/counting')
      || /\/pallet-groups|\/receipts|\/pools|\/exceptions/.test(requestPath)
    ))).toBe(false);

    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '156-e2e-locations.json'),
      JSON.stringify({
        tag,
        imports: {
          first: { import_id: imported1.body.import_id, file_name: fileName1 },
          second: { import_id: imported2.body.import_id, file_name: fileName2 },
        },
        drawing: {
          object: objectDrawing,
          registration: drawingDetail.body.registration,
          items: drawingDetail.body.items.map((item) => ({
            line_id: item.line_id,
            line_kind: item.line_kind,
            import_id: item.import_id,
            source_file_name: item.source_file_name,
            source_sheet_name: item.source_sheet_name,
            source_row_no: item.source_row_no,
            pallet_no: item.pallet_no,
            pallet_description: item.pallet_description,
            drawing_no: item.drawing_no,
            item_name: item.item_name,
            unit: item.unit,
            listed_quantity: item.listed_quantity,
            delivery_note_no: item.delivery_note_no,
            has_actual_quantity: Object.hasOwn(item, 'actual_quantity'),
          })),
        },
        manual: {
          object: objectManual,
          registration: manualDetail.body.registration,
          items: manualDetail.body.items,
        },
        legacy: {
          object: objectLegacy,
          receipt: legacyDetail.body.receipt,
          source: legacyDetail.body.source || null,
          items: legacyDetail.body.items,
          registration_is_null: legacyDetail.body.registration === null,
        },
        reconciliation: {
          unfiltered_total: unfilteredObjects.length,
          q_total: qObjects.body.total,
          q_location_total: qLocations.body.total,
          q_with_second_import_total: filteredObjects.body.total,
          q_with_location_total: locationFiltered.body.total,
          list_shows_second_import_filter: true,
          detail_source_files: drawingDetail.body.sources.map((source) => source.source_file_name),
          page_uses_only_import_ids_and_sources: true,
          legacy_preserved: true,
          drawing_items_have_no_actual_quantity: true,
          manual_items_have_no_actual_quantity: true,
          legacy_items_keep_actual_quantity: true,
          card_count_texts: qLocations.body.locations,
        },
        layoutMeasurements: measurements,
        pageRequests: observedRequests.map(({ method, path: requestPath }) => ({
          method,
          path: requestPath,
        })),
        distinctPaths,
      }, null, 2),
    );
  } finally {
    await api.dispose();
  }
});

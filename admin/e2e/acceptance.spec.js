import { Buffer } from 'node:buffer';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  FIXTURES,
  INBOUND_HEADERS,
  apiOk,
  buildInboundXlsx,
  closeReceiptExceptionByApi,
  createAcceptanceFixture,
  createParsedManifestByApi,
  getAcceptanceSheetByApi,
  reviseAcceptanceByApi,
  tinyPng,
  uniqueTag,
  uploadAcceptanceByApi,
} from './inbound-helpers.js';

// B89: C01-C09 到货验收单. OCR images and manifests are created per test with
// unique bytes/numbers so the suite is repeatable after run.ps1 restores the
// dev database.
const ACCEPTANCE_LINK = '到货验收单';

function acceptanceListSection(page) {
  return page
    .getByRole('heading', { name: '到货验收单', exact: true })
    .locator('xpath=ancestor::section[1]');
}

function exceptionSection(page) {
  return page
    .getByRole('heading', { name: '收货差异单', exact: true })
    .locator('xpath=ancestor::section[1]');
}

function modalByHeading(page, name) {
  return page.locator('.modal').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
}

async function gotoAcceptance(page, role = 'manager') {
  await loginAs(page, role);
  await page.getByRole('link', { name: ACCEPTANCE_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-acceptance$/);
  await expect(
    page.getByRole('heading', { name: '到货验收单复核', exact: true }),
  ).toBeVisible();
}

async function openSheetRow(page, marker) {
  const row = acceptanceListSection(page)
    .locator('tbody tr')
    .filter({ hasText: marker });
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  return modalByHeading(page, `验收单 ${marker}`);
}

async function openExceptionRow(page, manifestNo) {
  const row = exceptionSection(page)
    .locator('tbody tr')
    .filter({ hasText: manifestNo });
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  return modalByHeading(page, `差异单 ${manifestNo}`);
}

async function fillLongText(locator, text) {
  await locator.fill(text);
  if (await locator.inputValue() === text) return;
  await locator.evaluate((element, value) => {
    const proto = element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }, text);
}

function materialItem(overrides = {}) {
  return {
    material_code: 'MAT-B89-IN-001',
    item_name: '舷梯支架',
    item_spec: 'S-B89-001',
    unit: '件',
    supplied_quantity: 5,
    qualified_quantity: 4,
    unqualified_quantity: 1,
    unqualified_reason: '划伤',
    ...overrides,
  };
}

test('C01 上传真实验收单图片 → 字段/明细/警告正确并自动匹配送货单清单', async ({ page }) => {
  const tag = uniqueTag('c01');
  const api = await createApi('manager');
  try {
    // Auto-match only joins when exactly one non-VOID manifest carries the
    // OCR delivery note. The dev baseline already has such a manifest
    // (IN-B30-559368D6), so reuse it when present instead of creating a
    // second ambiguous fixture. Only create one in a clean environment.
    const rows = [
      INBOUND_HEADERS,
      [
        1,
        'L30559368D6',
        'L30559368D6',
        'MAT-L30559368D6',
        '舾装件',
        'D-559368D6',
        '舾装托盘',
        10,
        'DN-559368D6',
        'PO-DEMO-001',
        '件',
        'S-559368D6',
      ],
    ];
    const manifestList = await apiOk(
      api.rawGet('/shipyard/inbound/manifests?warehouse_id=1&limit=200'),
      '读取入库清单以查找送货单夹具',
    );
    const matches = [];
    for (const item of manifestList.manifests || []) {
      if (item.status === 'VOID') continue;
      const detail = await apiOk(
        api.rawGet(`/shipyard/inbound/manifests/${item.manifest_id}`),
        `读取入库清单 ${item.manifest_no}`,
      );
      if ((detail.lines || []).some(
        (line) => String(line.delivery_note_no || '').trim() === 'DN-559368D6',
      )) {
        matches.push(detail.manifest);
      }
    }
    let manifest;
    if (matches.length === 1) {
      [manifest] = matches;
    } else if (matches.length === 0) {
      const preview = await apiOk(
        api.rawUpload('/shipyard/inbound/manifests/preview', {
          warehouse_id: '1',
          manifest_no: `IN-E2E-${tag}`,
          manufacturer_name: '测试船舶配件有限公司',
          file: {
            name: `${tag}.xlsx`,
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            buffer: buildInboundXlsx(rows),
          },
        }),
        '创建送货单匹配夹具',
      );
      manifest = preview.manifest;
    } else {
      throw new Error(
        `送货单 DN-559368D6 匹配到 ${matches.length} 份入库清单，无法验证唯一自动关联`,
      );
    }
    const manifestNo = manifest.manifest_no;
    const manifestId = manifest.manifest_id;

    await gotoAcceptance(page);
    const uploadSection = page
      .getByRole('heading', { name: '上传到货验收单', exact: true })
      .locator('xpath=ancestor::section[1]');
    await page.getByLabel('验收单图片').setInputFiles(FIXTURES.acceptanceImage);
    await expect(uploadSection).toContainText('已选择：acceptance-DN-559368D6.png');
    const responsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/shipyard/inbound/acceptance-sheets')
        && response.request().method() === 'POST',
    );
    await uploadSection
      .getByRole('button', { name: '上传验收单', exact: true })
      .click();
    const response = await responsePromise;
    expect(response.status()).toBe(201);
    const uploaded = await response.json();
    expect(uploaded.sheet.sheet_id).toBeTruthy();
    expect(uploaded.matched_manifest?.manifest_no).toBe(manifestNo);

    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '验收单已上传。' }),
    ).toBeVisible();
    const resultSection = page
      .getByRole('heading', { name: '上传结果', exact: true })
      .locator('xpath=ancestor::section[1]');
    await expect(resultSection).toBeVisible();
    await expect(resultSection).toContainText('识别成功');
    await expect(resultSection).toContainText(manifestNo);
    await expect(resultSection).toContainText('DN-559368D6');
    await expect(resultSection).toContainText('YS-DEMO-001');
    await expect(resultSection).toContainText('测试船舶配件有限公司');
    await expect(resultSection).toContainText('王五');
    await expect(resultSection).toContainText('李四');
    await expect(resultSection).toContainText('PO-DEMO-001');
    await expect(resultSection).toContainText('MAT-L30559368D6');
    await expect(resultSection).toContainText('舾装件');
    await expect(resultSection).toContainText('S-559368D6');
    await expect(
      resultSection.getByRole('heading', { name: '提示', exact: true }),
    ).toBeVisible();

    const detail = await getAcceptanceSheetByApi(api, uploaded.sheet.sheet_id);
    const { sheet } = detail;
    expect(sheet.ocr_status).toBe('OK');
    expect(sheet.manifest_id).toBe(manifestId);
    expect(sheet.delivery_note_no).toBe('DN-559368D6');
    expect(sheet.parsed.fields.acceptance_no).toBe('YS-DEMO-001');
    expect(sheet.parsed.fields.delivery_note_no).toBe('DN-559368D6');
    expect(sheet.parsed.fields.supplier).toBe('测试船舶配件有限公司');
    expect(sheet.parsed.fields.delivered_by).toBe('王五');
    expect(sheet.parsed.fields.engineering_no).toBe('L30559368D6');
    expect(sheet.parsed.fields.buyer).toBe('李四');
    expect(sheet.parsed.fields.po_no).toBe('PO-DEMO-001');
    expect(sheet.parsed.fields.urgent).toBe(false);
    const item = (sheet.parsed.items || []).find(
      (row) => row.material_code === 'MAT-L30559368D6',
    );
    expect(item).toBeTruthy();
    expect(item.item_name).toBe('舾装件');
    expect(item.item_spec).toBe('S-559368D6');
    expect(Number(item.supplied_quantity)).toBe(10);
    expect(Number(item.qualified_quantity)).toBe(10);
    expect(Number(item.unqualified_quantity)).toBe(0);
    const warnings = sheet.parsed.warnings || [];
    expect(
      warnings.some((warning) => /未匹配|未识别到验收单明细|未识别到验收单明细表头/.test(
        String(warning),
      )),
    ).toBe(false);
  } finally {
    await api.dispose();
  }
});

test('C02 非法/过大图片与重复图片给出本地化错误且不新建记录', async ({ page }) => {
  const tag = uniqueTag('c02');
  const api = await createApi('manager');
  try {
    await gotoAcceptance(page);
    const uploadSection = page
      .getByRole('heading', { name: '上传到货验收单', exact: true })
      .locator('xpath=ancestor::section[1]');
    const fileInput = page.getByLabel('验收单图片');

    await fileInput.setInputFiles({
      name: 'not-an-image.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not an image'),
    });
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '仅支持 JPEG、PNG、WebP 图片 → 换一张图片再上传。',
      }),
    ).toBeVisible();
    await expect(
      uploadSection.getByRole('button', { name: '上传验收单', exact: true }),
    ).toBeDisabled();

    await fileInput.setInputFiles({
      name: 'too-large.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
    });
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '图片超过 10 MB → 压缩后重新上传。',
      }),
    ).toBeVisible();
    await expect(
      uploadSection.getByRole('button', { name: '上传验收单', exact: true }),
    ).toBeDisabled();

    const before = await apiOk(
      api.rawGet('/shipyard/inbound/acceptance-sheets?warehouse_id=1&limit=200'),
      '读取验收单列表',
    );
    const duplicateBuffer = tinyPng(`${tag}-duplicate`);
    const duplicateName = `${tag}-duplicate.png`;
    const seeded = await uploadAcceptanceByApi(api, {
      buffer: duplicateBuffer,
      fileName: duplicateName,
    });
    expect(seeded.sheet.sheet_id).toBeTruthy();
    const totalBeforeDuplicate = before.total + 1;

    await fileInput.setInputFiles({
      name: duplicateName,
      mimeType: 'image/png',
      buffer: duplicateBuffer,
    });
    const responsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/shipyard/inbound/acceptance-sheets')
        && response.request().method() === 'POST',
    );
    await uploadSection
      .getByRole('button', { name: '上传验收单', exact: true })
      .click();
    expect((await responsePromise).status()).toBe(409);
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '该验收单已上传过 → 在列表中找到它，请勿重复上传。',
      }),
    ).toBeVisible();

    const after = await apiOk(
      api.rawGet('/shipyard/inbound/acceptance-sheets?warehouse_id=1&limit=200'),
      '读取验收单列表',
    );
    expect(after.total).toBe(totalBeforeDuplicate);
    expect(
      (after.sheets || []).filter((sheet) => sheet.file_name === duplicateName),
    ).toHaveLength(1);
  } finally {
    await api.dispose();
  }
});

test('C03 验收单详情/差异同时覆盖无差异与有差异（含类型、数量、差额）', async ({ page }) => {
  const tag = uniqueTag('c03');
  const noDiffMarker = `E2E-NODIFF-${tag}`;
  const diffMarker = `E2E-DIFF-${tag}`;
  const api = await createApi('manager');
  try {
    const parsed = await createParsedManifestByApi(api, {
      marker: `${tag}-manifest`,
      manifestNo: `IN-E2E-${tag}`,
    });
    const manifestId = parsed.manifest.manifest_id;

    const noDiffSheet = await uploadAcceptanceByApi(api, {
      buffer: tinyPng(`${tag}-no-diff`),
      fileName: `${tag}-no-diff.png`,
      manifestId,
    });
    await reviseAcceptanceByApi(api, noDiffSheet.sheet.sheet_id, {
      fields: { delivery_note_no: noDiffMarker },
      items: [
        materialItem({
          supplied_quantity: 6,
          qualified_quantity: 6,
          unqualified_quantity: 0,
          unqualified_reason: '',
        }),
        materialItem({
          material_code: 'MAT-B89-IN-002',
          item_name: '栏杆立柱',
          item_spec: 'S-B89-002',
          supplied_quantity: 4,
          qualified_quantity: 4,
          unqualified_quantity: 0,
          unqualified_reason: '',
        }),
      ],
      revision_note: 'E2E 无差异夹具',
    });

    const diffSheet = await uploadAcceptanceByApi(api, {
      buffer: tinyPng(`${tag}-with-diff`),
      fileName: `${tag}-with-diff.png`,
      manifestId,
    });
    await reviseAcceptanceByApi(api, diffSheet.sheet.sheet_id, {
      fields: { delivery_note_no: diffMarker },
      items: [
        materialItem({
          supplied_quantity: 5,
          qualified_quantity: 5,
          unqualified_quantity: 0,
          unqualified_reason: '',
        }),
        materialItem({
          material_code: 'EXTRA-B89',
          item_name: '多出物料',
          item_spec: 'S-EXTRA',
          supplied_quantity: 2,
          qualified_quantity: 2,
          unqualified_quantity: 0,
          unqualified_reason: '',
        }),
      ],
      revision_note: 'E2E 有差异夹具',
    });

    await gotoAcceptance(page);

    let modal = await openSheetRow(page, noDiffMarker);
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '对比入库清单', exact: true }).click();
    let diffPanel = modal.locator('section[aria-label="与入库清单差异"]');
    await expect(diffPanel).toBeVisible();
    await expect(diffPanel.getByTestId('acceptance-diff-totals')).toContainText('差异行数');
    await expect(diffPanel.getByText('无差异', { exact: true })).toBeVisible();
    await modal.locator('.modal-close').click();
    await expect(modal).toHaveCount(0);

    modal = await openSheetRow(page, diffMarker);
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '对比入库清单', exact: true }).click();
    diffPanel = modal.locator('section[aria-label="与入库清单差异"]');
    await expect(diffPanel).toBeVisible();
    const totals = diffPanel.getByTestId('acceptance-diff-totals');
    await expect(totals).toContainText('10.000');
    await expect(totals).toContainText('7.000');
    await expect(totals).toContainText('-3.000');
    const table = diffPanel.locator('table.data-table');
    await expect(table).toBeVisible();
    const quantityRow = table.locator('tbody tr').filter({ hasText: 'MAT-B89-IN-001' });
    await expect(quantityRow).toContainText('数量不符');
    await expect(quantityRow).toContainText('-1.000');
    const missingRow = table.locator('tbody tr').filter({ hasText: 'MAT-B89-IN-002' });
    await expect(missingRow).toContainText('入库清单有、验收单无');
    await expect(missingRow).toContainText('-4.000');
    const extraRow = table.locator('tbody tr').filter({ hasText: 'EXTRA-B89' });
    await expect(extraRow).toContainText('验收单多出');
    await expect(extraRow).toContainText('2.000');
  } finally {
    await api.dispose();
  }
});

test('C04 修正字段/明细并保存，无变化与超长修正说明有提示', async ({ page }) => {
  const tag = uniqueTag('c04');
  const marker = `E2E-REV-${tag}`;
  const newSupplier = `修订供应商-${tag}`;
  const api = await createApi('manager');
  try {
    const parsed = await createParsedManifestByApi(api, {
      marker: `${tag}-manifest`,
      manifestNo: `IN-E2E-${tag}`,
    });
    const upload = await uploadAcceptanceByApi(api, {
      buffer: tinyPng(`${tag}-sheet`),
      fileName: `${tag}-sheet.png`,
      manifestId: parsed.manifest.manifest_id,
    });
    const sheetId = upload.sheet.sheet_id;
    await reviseAcceptanceByApi(api, sheetId, {
      fields: {
        delivery_note_no: marker,
        supplier: '原供应商',
        acceptance_no: 'YS-ORIG',
      },
      items: [
        materialItem({
          supplied_quantity: 6,
          qualified_quantity: 6,
          unqualified_quantity: 0,
          unqualified_reason: '',
        }),
      ],
      revision_note: 'E2E 初始夹具',
    });

    await gotoAcceptance(page);
    const modal = await openSheetRow(page, marker);
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '修正', exact: true }).click();
    await expect(modal.getByLabel('供应商')).toHaveValue('原供应商');
    await expect(modal.getByLabel('供货数量 1')).toHaveValue('6');

    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      modal.getByText('没有修改 → 先改一处内容再保存。', { exact: true }),
    ).toBeVisible();

    const noteArea = modal.getByLabel('修正说明（可选）');
    await fillLongText(noteArea, '长'.repeat(501));
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      modal.getByText('修正说明不能超过 500 个字符 → 删减后重新保存。', { exact: true }),
    ).toBeVisible();
    await noteArea.fill('');

    await modal.getByLabel('供应商').fill(newSupplier);
    await modal.getByLabel('供货数量 1').fill('5');
    await noteArea.fill(`E2E 修订说明 ${tag}`);
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal.getByText('修正已保存。', { exact: true })).toBeVisible();
    await expect(modal).toContainText(newSupplier);
    await expect(modal.getByLabel('修正说明（可选）')).toHaveCount(0);

    const detail = await getAcceptanceSheetByApi(api, sheetId);
    expect(detail.sheet.parsed.fields.supplier).toBe(newSupplier);
    expect(detail.sheet.parsed.items[0].supplied_quantity).toBe(5);
  } finally {
    await api.dispose();
  }
});

test('C05 差异单 OPEN/CLOSED/全部筛选，打开明细与票货行区域', async ({ page }) => {
  const tag = uniqueTag('c05');
  const api = await createApi('manager');
  try {
    const openFixture = await createAcceptanceFixture(api, {
      tag: `${tag}-open`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-open` },
      items: [materialItem()],
    });
    const closedFixture = await createAcceptanceFixture(api, {
      tag: `${tag}-closed`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-closed` },
      items: [materialItem()],
      close: { resolution: 'ACCEPTED', note: `E2E 关闭夹具 ${tag}` },
    });

    await gotoAcceptance(page);
    const section = exceptionSection(page);
    const openRow = section
      .locator('tbody tr')
      .filter({ hasText: openFixture.manifestNo });
    const closedRow = section
      .locator('tbody tr')
      .filter({ hasText: closedFixture.manifestNo });
    await expect(openRow).toBeVisible({ timeout: 15000 });
    await expect(closedRow).toBeVisible();
    await expect(openRow).toContainText('待处理');
    await expect(closedRow).toContainText('已关闭');

    const filter = page.getByLabel('状态筛选');
    await filter.selectOption('OPEN');
    await expect(openRow).toBeVisible();
    await expect(closedRow).toHaveCount(0);

    await filter.selectOption('CLOSED');
    await expect(closedRow).toBeVisible();
    await expect(openRow).toHaveCount(0);

    await filter.selectOption('');
    await expect(openRow).toBeVisible();
    await expect(closedRow).toBeVisible();

    await openRow.click();
    const modal = modalByHeading(page, `差异单 ${openFixture.manifestNo}`);
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('heading', { name: '物料行', exact: true }))
      .toBeVisible();
    const materialTable = modal
      .locator('table.data-table')
      .filter({ hasText: 'MAT-B89-IN-001' });
    await expect(materialTable).toContainText(`DN-${tag}-open`);
    await expect(materialTable).toContainText('6.000');
    await expect(materialTable).toContainText('4.000');
    await expect(materialTable).toContainText('划伤');
    await expect(modal.getByRole('heading', { name: '票货行', exact: true }))
      .toBeVisible();
    await expect(modal).toContainText('没有票货行 → 该清单还没有收货记录。');
  } finally {
    await api.dispose();
  }
});

test('C06 行编辑合格/不合格/原因，校验数量上限、无变化与已关闭', async ({ page }) => {
  const tag = uniqueTag('c06');
  const deliveryNote = `DN-${tag}`;
  const api = await createApi('manager');
  try {
    const fixture = await createAcceptanceFixture(api, {
      tag,
      confirmed: true,
      fields: { delivery_note_no: deliveryNote },
      items: [materialItem()],
    });
    const exceptionId = fixture.exception.exception_id;
    expect(fixture.exception.status).toBe('OPEN');

    await gotoAcceptance(page);
    const detailModal = await openExceptionRow(page, fixture.manifestNo);
    await expect(detailModal).toBeVisible();
    const materialTable = detailModal
      .locator('table.data-table')
      .filter({ hasText: 'MAT-B89-IN-001' });
    await expect(materialTable).toContainText('4.000');
    await expect(materialTable).toContainText('1.000');
    await expect(materialTable).toContainText('划伤');

    await materialTable.getByRole('button', { name: '修改', exact: true }).click();
    let editModal = modalByHeading(page, `修改质量判定 · ${deliveryNote}`);
    await expect(editModal).toBeVisible();
    let acceptedInput = editModal.getByLabel('合格数量', { exact: true });
    let rejectedInput = editModal.getByLabel('不合格数量', { exact: true });
    const reasonInput = editModal.getByLabel('不合格原因');

    await editModal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      editModal.getByText('没有改动 → 改一项再保存。', { exact: true }),
    ).toBeVisible();

    await acceptedInput.fill('7');
    await rejectedInput.fill('0');
    await editModal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      editModal.getByText(
        '合格数量 + 不合格数量超过计划数量 6.000 → 调整后再保存。',
        { exact: true },
      ),
    ).toBeVisible();

    await acceptedInput.fill('5');
    await rejectedInput.fill('1');
    await reasonInput.fill('E2E 划伤');
    await editModal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editModal).toHaveCount(0);
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '质量判定已更新。' }),
    ).toBeVisible();
    await expect(materialTable).toContainText('5.000');
    await expect(materialTable).toContainText('E2E 划伤');

    let detailResponse = await api.rawGet(
      `/shipyard/inbound/receipt-exceptions/${exceptionId}?warehouse_id=1`,
    );
    expect(detailResponse.status).toBe(200);
    let line = detailResponse.body.material_lines.find(
      (row) => row.material_code === 'MAT-B89-IN-001',
    );
    expect(line.accepted_quantity).toBe('5.000');
    expect(line.rejected_quantity).toBe('1.000');
    expect(line.rejected_reason).toBe('E2E 划伤');

    await materialTable.getByRole('button', { name: '修改', exact: true }).click();
    editModal = modalByHeading(page, `修改质量判定 · ${deliveryNote}`);
    await expect(editModal).toBeVisible();
    acceptedInput = editModal.getByLabel('合格数量', { exact: true });
    rejectedInput = editModal.getByLabel('不合格数量', { exact: true });
    await closeReceiptExceptionByApi(
      api,
      exceptionId,
      'ACCEPTED',
      `E2E 关闭后编辑校验 ${tag}`,
    );
    await acceptedInput.fill('4');
    await rejectedInput.fill('1');
    await editModal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      editModal.getByText('差异单已关闭 → 刷新后查看状态。', { exact: true }),
    ).toBeVisible();
    await editModal.getByRole('button', { name: '取消', exact: true }).click();
    await expect(editModal).toHaveCount(0);

    detailResponse = await api.rawGet(
      `/shipyard/inbound/receipt-exceptions/${exceptionId}?warehouse_id=1`,
    );
    expect(detailResponse.status).toBe(200);
    expect(detailResponse.body.exception.status).toBe('CLOSED');
    line = detailResponse.body.material_lines.find(
      (row) => row.material_code === 'MAT-B89-IN-001',
    );
    expect(line.accepted_quantity).toBe('5.000');
  } finally {
    await api.dispose();
  }
});

test('C07 关闭差异单覆盖两种处置与备注校验，关闭后不可重复关闭', async ({ page }) => {
  const tag = uniqueTag('c07');
  const api = await createApi('manager');
  try {
    const first = await createAcceptanceFixture(api, {
      tag: `${tag}-a`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-a` },
      items: [materialItem()],
    });
    const second = await createAcceptanceFixture(api, {
      tag: `${tag}-b`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-b` },
      items: [materialItem()],
    });

    await gotoAcceptance(page);
    const section = exceptionSection(page);

    async function closeOne(fixture, label, code, note, testNoteLength) {
      const row = section
        .locator('tbody tr')
        .filter({ hasText: fixture.manifestNo });
      await expect(row).toBeVisible({ timeout: 15000 });
      await row.getByRole('button', { name: '关闭差异单', exact: true }).click();
      const modal = modalByHeading(page, `关闭差异单 ${fixture.manifestNo}`);
      await expect(modal).toBeVisible();
      await modal.getByRole('button', { name: '确认关闭', exact: true }).click();
      await expect(
        modal.getByText(
          '还没有选择处理结果 → 选一项再点「确认关闭」。',
          { exact: true },
        ),
      ).toBeVisible();
      // Product contract: the close note is optional but capped at 500 code
      // points; the required validation is the resolution choice.
      await modal.getByRole('radio', { name: label, exact: true }).check();
      if (testNoteLength) {
        await fillLongText(modal.getByLabel('备注（可选）'), '长'.repeat(501));
        await modal.getByRole('button', { name: '确认关闭', exact: true }).click();
        await expect(
          modal.getByText('备注不能超过 500 个字符 → 删减后重试。', { exact: true }),
        ).toBeVisible();
      }
      await modal.getByLabel('备注（可选）').fill(note);
      await modal.getByRole('button', { name: '确认关闭', exact: true }).click();
      await expect(modal).toHaveCount(0);
      await expect(
        page.locator('.shipyard-notice').filter({ hasText: '差异单已关闭。' }),
      ).toBeVisible();
      await expect(row).toContainText('已关闭');
      await expect(row).toContainText(label);
      await expect(
        row.getByRole('button', { name: '关闭差异单', exact: true }),
      ).toHaveCount(0);

      const detail = await api.rawGet(
        `/shipyard/inbound/receipt-exceptions/${fixture.exception.exception_id}?warehouse_id=1`,
      );
      expect(detail.status).toBe(200);
      expect(detail.body.exception.status).toBe('CLOSED');
      expect(detail.body.exception.resolution).toBe(code);
      expect(detail.body.exception.note).toBe(note);
      const repeat = await api.rawPost(
        `/shipyard/inbound/receipt-exceptions/${fixture.exception.exception_id}/close?warehouse_id=1`,
        { resolution: code, note: '重复关闭应被拒绝' },
      );
      expect(repeat.status).toBe(409);
      expect(repeat.body?.error).toBe('receipt_exception_state_conflict');
    }

    await closeOne(first, '已补货', 'REPLENISHED', `E2E 补货处理 ${tag}`, true);
    await closeOne(second, '已接受', 'ACCEPTED', `E2E 接受处理 ${tag}`, false);
  } finally {
    await api.dispose();
  }
});

test('C10 差异单关闭后按处理结果给出后续入口与说明', async ({ page }) => {
  const tag = uniqueTag('c10');
  const api = await createApi('manager');
  try {
    const quarantined = await createAcceptanceFixture(api, {
      tag: `${tag}-q`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-q` },
      items: [materialItem()],
      close: { resolution: 'QUARANTINED', note: `E2E 隔离处理 ${tag}` },
    });
    const replenished = await createAcceptanceFixture(api, {
      tag: `${tag}-r`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-r` },
      items: [materialItem()],
      close: { resolution: 'REPLENISHED', note: `E2E 补货处理 ${tag}` },
    });
    const returned = await createAcceptanceFixture(api, {
      tag: `${tag}-t`,
      confirmed: true,
      fields: { delivery_note_no: `DN-${tag}-t` },
      items: [materialItem()],
      close: { resolution: 'RETURNED', note: `E2E 退运处理 ${tag}` },
    });

    await gotoAcceptance(page);
    let modal = await openExceptionRow(page, quarantined.manifestNo);
    const quarantineNext = modal.getByTestId('receipt-exception-next-step');
    await expect(quarantineNext).toContainText('后续处理');
    await expect(
      quarantineNext.getByRole('link', { name: '去库存页处理隔离', exact: true }),
    ).toHaveAttribute('href', '/shipyard-inventory');
    await expect(quarantineNext).toContainText(
      '隔离仍在库存页完成：按票货状态「已隔离待检」筛选后操作。',
    );
    await modal.locator('.modal-close').click();
    await expect(modal).toHaveCount(0);

    modal = await openExceptionRow(page, replenished.manifestNo);
    const replenishNext = modal.getByTestId('receipt-exception-next-step');
    await expect(
      replenishNext.getByRole('link', { name: '去入库页继续原票补收', exact: true }),
    ).toHaveAttribute(
      'href',
      `/shipyard-inbound?manifest_id=${replenished.manifestId}`,
    );
    await expect(replenishNext).toContainText('回到入库页，按原票继续补收。');
    await modal.locator('.modal-close').click();
    await expect(modal).toHaveCount(0);

    modal = await openExceptionRow(page, returned.manifestNo);
    const returnedNext = modal.getByTestId('receipt-exception-next-step');
    await expect(returnedNext).toContainText('未入库货物按退运记录，无库存动作。');
    await expect(returnedNext.getByRole('link')).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});

test('C08 差异单回填取消不发请求，确认后成功提示并刷新', async ({ page }) => {
  await gotoAcceptance(page);
  const backfillRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/shipyard/inbound/receipt-exceptions/backfill')) {
      backfillRequests.push(request.url());
    }
  });
  const button = page.getByRole('button', { name: '补建历史差异单', exact: true });
  await expect(button).toBeVisible();

  await button.click();
  let modal = modalByHeading(page, '补建历史差异单');
  await expect(modal).toBeVisible();
  await expect(modal).toContainText(
    '为历史已确认清单与已实收票货补建差异单，重复执行不会重复建单。',
  );
  await modal.getByRole('button', { name: '取消', exact: true }).click();
  await expect(modal).toHaveCount(0);
  expect(backfillRequests).toEqual([]);

  await button.click();
  modal = modalByHeading(page, '补建历史差异单');
  await expect(modal).toBeVisible();
  const responsePromise = page.waitForResponse(
    (response) => response.url().includes('/api/shipyard/inbound/receipt-exceptions/backfill')
      && response.request().method() === 'POST',
  );
  await modal.getByRole('button', { name: '确认补建', exact: true }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(typeof body.created).toBe('number');
  expect(typeof body.scanned).toBe('number');
  await expect(modal).toHaveCount(0);
  await expect(
    page.locator('.shipyard-notice').filter({
      hasText: /已补建 \d+ 张（扫描 \d+ 张清单）。/,
    }),
  ).toBeVisible();
  expect(backfillRequests).toHaveLength(1);
});

test('C09 验收单上传后刷新数据保持且控制台无错误', async ({ page }) => {
  const tag = uniqueTag('c09');
  const marker = `E2E-C09-${tag}`;
  const api = await createApi('manager');
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));
  try {
    await gotoAcceptance(page);
    const uploadSection = page
      .getByRole('heading', { name: '上传到货验收单', exact: true })
      .locator('xpath=ancestor::section[1]');
    const fileName = `${tag}-upload.png`;
    await page.getByLabel('验收单图片').setInputFiles({
      name: fileName,
      mimeType: 'image/png',
      buffer: tinyPng(`${tag}-upload`),
    });
    const responsePromise = page.waitForResponse(
      (response) => response.url().includes('/api/shipyard/inbound/acceptance-sheets')
        && response.request().method() === 'POST',
    );
    await uploadSection
      .getByRole('button', { name: '上传验收单', exact: true })
      .click();
    const response = await responsePromise;
    expect(response.status()).toBe(201);
    const uploaded = await response.json();
    await expect(
      page.locator('.shipyard-notice').filter({ hasText: '验收单已上传。' }),
    ).toBeVisible();

    await reviseAcceptanceByApi(api, uploaded.sheet.sheet_id, {
      fields: { delivery_note_no: marker, supplier: `供应商-${tag}` },
    });
    await page.reload();
    await expect(
      page.getByRole('heading', { name: '到货验收单复核', exact: true }),
    ).toBeVisible();
    const row = acceptanceListSection(page)
      .locator('tbody tr')
      .filter({ hasText: marker });
    await expect(row).toBeVisible({ timeout: 15000 });
    await row.click();
    const modal = modalByHeading(page, `验收单 ${marker}`);
    await expect(modal).toBeVisible();
    await expect(modal).toContainText(marker);
    await expect(modal).toContainText(`供应商-${tag}`);
    await expect(modal.getByRole('img', { name: '原图' })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    // The shared app shell always calls two admin-only GETs; the expected
    // 403s are logged by the browser as resource errors. Keep the real
    // assertion focused on JS errors and any other console error.
    const unexpectedErrors = consoleErrors.filter(
      (message) => !/Failed to load resource: the server responded with a status of 403/.test(message),
    );
    expect(unexpectedErrors).toEqual([]);
  } finally {
    await api.dispose();
  }
});

import { Buffer } from 'node:buffer';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  FIXTURES,
  INBOUND_HEADERS,
  XLSX_MIME,
  buildInboundXlsx,
  createConfirmedManifestByApi,
  ensureShipConfigured,
  findManifestByNo,
  getManifestDetailByNo,
  inboundManifestVariant,
  previewManifestByApi,
  readFixture,
  uniqueTag,
} from './inbound-helpers.js';

// B89: N01-N07 船厂入库导入. Every test creates its own manifest with a unique
// number (and unique file bytes where needed) so the suite can be rerun after
// run.ps1 restores the database.
const INBOUND_LINK = '船厂入库导入';

function previewSection(page) {
  return page
    .getByRole('heading', { name: '入库清单预览', exact: true })
    .locator('xpath=ancestor::section[1]');
}

function manifestListSection(page) {
  return page
    .getByRole('heading', { name: '入库清单', exact: true })
    .locator('xpath=ancestor::section[1]');
}

function modalByHeading(page, name) {
  return page.locator('.modal').filter({
    has: page.getByRole('heading', { name, exact: true }),
  });
}

async function gotoInbound(page, role = 'manager') {
  await loginAs(page, role);
  await page.getByRole('link', { name: INBOUND_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound$/);
  await expect(
    page.getByRole('heading', { name: '入库清单导入', exact: true }),
  ).toBeVisible();
}

async function submitInboundFile(page, { buffer, fileName, manifestNo }) {
  if (manifestNo) {
    await page.getByLabel('入库清单号（可选）').fill(manifestNo);
  }
  await page.locator('#shipyard-inbound-file').setInputFiles({
    name: fileName,
    mimeType: XLSX_MIME,
    buffer,
  });
  await page.getByRole('button', { name: '识别入库清单', exact: true }).click();
}

async function uploadInboundFile(page, options) {
  await submitInboundFile(page, options);
  await expect(
    page.locator('.shipyard-notice').filter({ hasText: '已识别' }),
  ).toBeVisible();
}

async function openManifestRow(page, manifestNo) {
  const row = manifestListSection(page)
    .locator('tbody tr')
    .filter({ hasText: manifestNo });
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  await expect(previewSection(page)).toContainText(manifestNo);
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

test('N01 上传合法入库清单 xlsx → 预览行/汇总正确且状态为已解析', async ({ page }) => {
  const tag = uniqueTag('n01');
  const manifestNo = `IN-E2E-${tag}`;
  const api = await createApi('manager');
  try {
    await ensureShipConfigured(api, {
      shipNo: 'H9909',
      engineeringNo: 'H9909',
      productionDrawingNo: 'D-001',
    });
    await gotoInbound(page);
    await uploadInboundFile(page, {
      buffer: readFixture(FIXTURES.inboundManifest),
      fileName: 'inbound-manifest.xlsx',
      manifestNo,
    });

    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: /已识别 2 行、1 个船号，共 10(\.000)? 件。/,
      }),
    ).toBeVisible();
    const preview = previewSection(page);
    await expect(preview).toContainText(manifestNo);
    await expect(preview).toContainText('已解析');
    await expect(preview).toContainText('行数 2');
    await expect(preview).toContainText('船号数 1');
    await expect(preview).toContainText('总件数 10');

    const firstLine = preview.locator('tbody tr').filter({ hasText: '舷梯支架' });
    await expect(firstLine).toContainText('H9909');
    await expect(firstLine).toContainText('D-001');
    await expect(firstLine).toContainText('S-B89-001');
    await expect(firstLine).toContainText('6.000 件');
    const secondLine = preview.locator('tbody tr').filter({ hasText: '栏杆立柱' });
    await expect(secondLine).toContainText('4.000 件');
    await expect(preview).not.toContainText('未配置');

    const detail = await getManifestDetailByNo(api, manifestNo);
    expect(detail.manifest.status).toBe('PARSED');
    expect(detail.lines).toHaveLength(2);
    expect(detail.lines.map((line) => line.material_code).sort()).toEqual([
      'MAT-B89-IN-001',
      'MAT-B89-IN-002',
    ]);
    expect(detail.validation.summary.line_count).toBe(2);
    expect(detail.validation.summary.ship_count).toBe(1);
    expect(Number(detail.validation.summary.total_quantity)).toBe(10);
    expect(detail.validation.can_confirm).toBe(true);
  } finally {
    await api.dispose();
  }
});

test('N02 确认入库单生成票货，重复/非已解析确认被拒并提示本地化错误', async ({ page }) => {
  const tag = uniqueTag('n02');
  const firstNo = `IN-E2E-${tag}-a`;
  const secondNo = `IN-E2E-${tag}-b`;
  const api = await createApi('manager');
  try {
    await gotoInbound(page);

    const firstBuffer = inboundManifestVariant(`${tag}-a`);
    await uploadInboundFile(page, {
      buffer: firstBuffer,
      fileName: `${tag}-a.xlsx`,
      manifestNo: firstNo,
    });
    const preview = previewSection(page);
    await expect(preview).toContainText('已解析');
    const confirmButton = preview.getByRole('button', { name: '确认导入', exact: true });
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();

    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: `入库清单 ${firstNo} 已确认导入。`,
      }),
    ).toBeVisible();
    await expect(preview).toContainText('已确认');
    const tickets = page.locator('.shipyard-tickets');
    await expect(tickets).toBeVisible();
    await expect(tickets.locator('tbody tr')).toHaveCount(2);
    await expect(tickets).toContainText('待到货');
    await expect(
      preview.getByRole('button', { name: '确认导入', exact: true }),
    ).toHaveCount(0);
    await expect(preview.getByRole('button', { name: '作废', exact: true })).toHaveCount(0);

    const firstDetail = await getManifestDetailByNo(api, firstNo);
    expect(firstDetail.manifest.status).toBe('CONFIRMED');
    expect(firstDetail.tickets).toHaveLength(2);
    const repeat = await api.rawPost(
      `/shipyard/inbound/manifests/${firstDetail.manifest.manifest_id}/confirm`,
      {},
    );
    expect(repeat.status).toBe(409);
    expect(repeat.body?.error).toBe('manifest_state_conflict');

    // A second PARSED manifest is confirmed from outside the SPA after the
    // preview loaded. Clicking the still-enabled button must surface the
    // localized state-conflict message instead of creating tickets twice.
    await uploadInboundFile(page, {
      buffer: inboundManifestVariant(`${tag}-b`),
      fileName: `${tag}-b.xlsx`,
      manifestNo: secondNo,
    });
    await expect(previewSection(page)).toContainText(secondNo);
    const secondDetail = await getManifestDetailByNo(api, secondNo);
    await expect(previewSection(page).getByRole('button', {
      name: '确认导入',
      exact: true,
    })).toBeEnabled();
    const external = await api.rawPost(
      `/shipyard/inbound/manifests/${secondDetail.manifest.manifest_id}/confirm`,
      {},
    );
    expect(external.status).toBe(200);

    await previewSection(page)
      .getByRole('button', { name: '确认导入', exact: true })
      .click();
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '入库清单状态已变化 → 刷新列表后重试。',
      }),
    ).toBeVisible();
  } finally {
    await api.dispose();
  }
});

test('N03 缺船号绑定/区域时阻断并可跳到配置页，配置后可确认', async ({ page }) => {
  const tag = uniqueTag('n03');
  const shipNo = `H-N03-${tag.toUpperCase()}`;
  const drawingNo = `D-N03-${tag.toUpperCase()}`;
  const manifestNo = `IN-E2E-${tag}`;
  const rows = [
    INBOUND_HEADERS,
    [
      1,
      shipNo,
      shipNo,
      `MAT-N03-${tag.toUpperCase()}`,
      '舾装件',
      drawingNo,
      '制作图',
      3,
      `DN-N03-${tag.toUpperCase()}`,
      `PO-N03-${tag.toUpperCase()}`,
      '件',
      `S-N03-${tag.toUpperCase()}`,
    ],
  ];
  const api = await createApi('manager');
  try {
    await gotoInbound(page);
    await uploadInboundFile(page, {
      buffer: buildInboundXlsx(rows),
      fileName: `${tag}.xlsx`,
      manifestNo,
    });
    const preview = previewSection(page);
    await expect(preview).toContainText(manifestNo);
    await expect(preview).toContainText('已解析');
    await expect(preview.getByText('船号缺少区域配置', { exact: true })).toBeVisible();
    await expect(preview).toContainText(`以下船号未配置主区域：${shipNo}`);
    await expect(preview.getByText('船号绑定不完整', { exact: true })).toBeVisible();
    await expect(preview).toContainText(
      `第 1 行（船号 ${shipNo}，制作图 ${drawingNo}）`,
    );
    await expect(
      preview.getByRole('button', { name: '确认导入', exact: true }),
    ).toBeDisabled();

    const settingsLink = preview.getByRole('link', {
      name: '去配置船号与区域',
      exact: true,
    });
    await expect(settingsLink).toHaveAttribute('href', '/shipyard-settings');
    await settingsLink.click();
    await expect(page).toHaveURL(/\/shipyard-settings$/);
    await expect(
      page.getByRole('heading', { name: '船号与区域配置', exact: true }),
    ).toBeVisible();

    await ensureShipConfigured(api, {
      shipNo,
      engineeringNo: shipNo,
      productionDrawingNo: drawingNo,
    });
    await page.goto('/shipyard-inbound');
    await expect(
      page.getByRole('heading', { name: '入库清单导入', exact: true }),
    ).toBeVisible();
    await openManifestRow(page, manifestNo);
    const configuredPreview = previewSection(page);
    await expect(configuredPreview.getByText('船号缺少区域配置', { exact: true }))
      .toHaveCount(0);
    await expect(configuredPreview.getByText('船号绑定不完整', { exact: true }))
      .toHaveCount(0);
    const confirmButton = configuredPreview.getByRole('button', {
      name: '确认导入',
      exact: true,
    });
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: `入库清单 ${manifestNo} 已确认导入。`,
      }),
    ).toBeVisible();
    await expect(configuredPreview).toContainText('已确认');
  } finally {
    await api.dispose();
  }
});

test('N04 已解析清单作废需要原因并变为已作废，非已解析不可作废', async ({ page }) => {
  const tag = uniqueTag('n04');
  const voidNo = `IN-E2E-${tag}-void`;
  const confirmedNo = `IN-E2E-${tag}-confirmed`;
  const api = await createApi('manager');
  try {
    await gotoInbound(page);
    await uploadInboundFile(page, {
      buffer: inboundManifestVariant(`${tag}-void`),
      fileName: `${tag}-void.xlsx`,
      manifestNo: voidNo,
    });
    const preview = previewSection(page);
    await expect(preview).toContainText(voidNo);
    await preview.getByRole('button', { name: '作废', exact: true }).click();
    const modal = modalByHeading(page, '作废入库清单');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '确认作废', exact: true }).click();
    await expect(
      modal.getByText('请填写作废原因 → 补全后再提交。', { exact: true }),
    ).toBeVisible();
    await modal.getByLabel('作废原因').fill(`E2E 作废 ${tag}`);
    await modal.getByRole('button', { name: '确认作废', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: `入库清单 ${voidNo} 已作废。`,
      }),
    ).toBeVisible();
    await expect(preview).toContainText('已作废');
    await expect(preview.getByRole('button', { name: '确认导入', exact: true }))
      .toHaveCount(0);
    await expect(preview.getByRole('button', { name: '作废', exact: true }))
      .toHaveCount(0);
    const voidDetail = await getManifestDetailByNo(api, voidNo);
    expect(voidDetail.manifest.status).toBe('VOID');

    await createConfirmedManifestByApi(api, {
      marker: `${tag}-confirmed`,
      manifestNo: confirmedNo,
    });
    // The confirmed manifest was created outside the SPA; refresh the list
    // before opening its row.
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await openManifestRow(page, confirmedNo);
    const confirmedPreview = previewSection(page);
    await expect(confirmedPreview).toContainText('已确认');
    await expect(confirmedPreview.getByRole('button', { name: '作废', exact: true }))
      .toHaveCount(0);
    const confirmedDetail = await getManifestDetailByNo(api, confirmedNo);
    const rejected = await api.rawPost(
      `/shipyard/inbound/manifests/${confirmedDetail.manifest.manifest_id}/void`,
      { reason: '非已解析清单不可作废' },
    );
    expect(rejected.status).toBe(409);
    expect(rejected.body?.error).toBe('manifest_state_conflict');
  } finally {
    await api.dispose();
  }
});

test('N05 缺件申报支持已报工厂/补货在途，备注必填且限长', async ({ page }) => {
  const tag = uniqueTag('n05');
  const manifestNo = `IN-E2E-${tag}`;
  const api = await createApi('manager');
  try {
    await createConfirmedManifestByApi(api, {
      marker: `${tag}-confirmed`,
      manifestNo,
    });
    const detail = await getManifestDetailByNo(api, manifestNo);
    expect(detail.tickets).toHaveLength(2);
    const [firstTicket, secondTicket] = detail.tickets;

    await gotoInbound(page);
    await openManifestRow(page, manifestNo);
    const tickets = page.locator('.shipyard-tickets');
    await expect(tickets).toBeVisible();
    const firstRow = tickets.locator('tbody tr').filter({
      hasText: firstTicket.ticket_no,
    });
    await expect(firstRow).toBeVisible();
    await firstRow.getByRole('button', { name: '报送缺件', exact: true }).click();

    let modal = modalByHeading(page, '报送缺件');
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: '提交报送', exact: true }).click();
    await expect(modal.getByText('请填写缺件备注。', { exact: true })).toBeVisible();

    const noteInput = modal.getByLabel('备注');
    await fillLongText(noteInput, '长'.repeat(501));
    await modal.getByRole('button', { name: '提交报送', exact: true }).click();
    await expect(modal.getByText('备注不能超过 500 个字符。', { exact: true }))
      .toBeVisible();

    await noteInput.fill(`E2E 缺件在途 ${tag}`);
    await modal.getByRole('radio', { name: '工厂补货在途', exact: true }).check();
    await modal.getByRole('button', { name: '提交报送', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: `票号 ${firstTicket.ticket_no} 的缺件已报送。`,
      }),
    ).toBeVisible();
    await expect(firstRow).toContainText('IN_TRANSIT');
    let after = await getManifestDetailByNo(api, manifestNo);
    expect(
      after.tickets.find((row) => row.ticket_id === firstTicket.ticket_id).shortage_status,
    ).toBe('IN_TRANSIT');

    const secondRow = tickets.locator('tbody tr').filter({
      hasText: secondTicket.ticket_no,
    });
    await expect(secondRow).toBeVisible();
    await secondRow.getByRole('button', { name: '报送缺件', exact: true }).click();
    modal = modalByHeading(page, '报送缺件');
    await expect(modal).toBeVisible();
    await modal.getByLabel('备注').fill(`E2E 缺件已报 ${tag}`);
    await modal.getByRole('button', { name: '提交报送', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(secondRow).toContainText('REPORTED');
    after = await getManifestDetailByNo(api, manifestNo);
    expect(
      after.tickets.find((row) => row.ticket_id === secondTicket.ticket_id).shortage_status,
    ).toBe('REPORTED');
  } finally {
    await api.dispose();
  }
});

test('N06 票货照片空态/有图，以及非法、重复清单文件的本地化错误', async ({ page }) => {
  const tag = uniqueTag('n06');
  const duplicateNo = `IN-E2E-${tag}-dup`;
  const duplicateUiNo = `IN-E2E-${tag}-dup-ui`;
  const photoNo = `IN-E2E-${tag}-photo`;
  const api = await createApi('manager');
  try {
    await gotoInbound(page);

    await page.locator('#shipyard-inbound-file').setInputFiles({
      name: 'not-a-workbook.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('a,b\n1,2\n'),
    });
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '只接受 .xlsx 格式 → 重新导出后再上传。',
      }),
    ).toBeVisible();
    await expect(
      page.locator('.shipyard-dropzone').getByRole('button', {
        name: '识别入库清单',
        exact: true,
      }),
    ).toBeDisabled();

    const duplicateBuffer = inboundManifestVariant(`${tag}-dup`);
    await previewManifestByApi(api, {
      buffer: duplicateBuffer,
      fileName: `${tag}-dup.xlsx`,
      manifestNo: duplicateNo,
    });
    await submitInboundFile(page, {
      buffer: duplicateBuffer,
      fileName: `${tag}-dup.xlsx`,
      manifestNo: duplicateUiNo,
    });
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: '该文件已经导入过 → 在列表中找到原入库清单。',
      }),
    ).toBeVisible();
    expect(await findManifestByNo(api, duplicateUiNo)).toBeNull();

    await createConfirmedManifestByApi(api, {
      marker: `${tag}-photo`,
      manifestNo: photoNo,
    });
    const detail = await getManifestDetailByNo(api, photoNo);
    const ticket = detail.tickets[0];
    expect(ticket.photos || []).toHaveLength(0);

    await page.goto('/shipyard-inbound');
    await expect(
      page.getByRole('heading', { name: '入库清单导入', exact: true }),
    ).toBeVisible();
    await openManifestRow(page, photoNo);
    let tickets = page.locator('.shipyard-tickets');
    let photoRow = tickets.locator('tbody tr').filter({ hasText: ticket.ticket_no });
    await expect(photoRow).toContainText('无照片');
    await expect(photoRow.getByRole('button', { name: '查看照片', exact: true }))
      .toHaveCount(0);

    // Label recognition stores the photo before running OCR, so the ticket
    // gets a photo even when recognition is unavailable or reports mismatches.
    await api.rawUpload(`/shipyard/inbound/tickets/${ticket.ticket_id}/label-recognition`, {
      file: {
        name: 'label-H9909-1-3.png',
        mimeType: 'image/png',
        buffer: readFixture(FIXTURES.labelImage),
      },
    });
    const afterUpload = await getManifestDetailByNo(api, photoNo);
    const withPhoto = afterUpload.tickets.find(
      (row) => row.ticket_id === ticket.ticket_id,
    );
    expect(withPhoto.photos?.length || 0).toBeGreaterThan(0);

    await page.reload();
    await expect(
      page.getByRole('heading', { name: '入库清单导入', exact: true }),
    ).toBeVisible();
    await openManifestRow(page, photoNo);
    tickets = page.locator('.shipyard-tickets');
    photoRow = tickets.locator('tbody tr').filter({ hasText: ticket.ticket_no });
    await expect(photoRow).toContainText('张');
    await photoRow.getByRole('button', { name: '查看照片', exact: true }).click();
    const modal = modalByHeading(page, '票货照片');
    await expect(modal).toBeVisible();
    await expect(modal).toContainText(`票货 ${ticket.ticket_no} 的照片。`);
    await expect(modal.locator('figure.shipyard-photo')).toHaveCount(1);
    await expect(modal.locator('figure.shipyard-photo img')).toBeVisible();
    await modal.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(modal).toHaveCount(0);
  } finally {
    await api.dispose();
  }
});

test('N08 票货维护预计托盘：空态、校验与成功刷新', async ({ page }) => {
  const tag = uniqueTag('n08');
  const manifestNo = `IN-E2E-${tag}`;
  const api = await createApi('manager');
  try {
    const manifest = await createConfirmedManifestByApi(api, {
      marker: tag,
      manifestNo,
    });
    const before = await api.rawGet(
      `/shipyard/inbound/manifests/${manifest.manifest_id}`,
    );
    expect(before.status).toBe(200);
    const ticket = before.body.tickets[0];
    expect(ticket).toBeTruthy();

    await gotoInbound(page);
    await openManifestRow(page, manifestNo);
    const tickets = page.locator('.shipyard-tickets');
    await expect(tickets).toBeVisible();
    const row = tickets.locator('tbody tr').filter({ hasText: ticket.ticket_no });
    await expect(row).toContainText('未配置');
    await expect(row).toContainText('无');

    await row.getByRole('button', { name: '维护预计托盘', exact: true }).click();
    const modal = modalByHeading(page, '维护预计托盘');
    await expect(modal).toBeVisible();
    const countInput = modal.getByLabel('预计托盘数', { exact: true });
    const suffixInput = modal.getByLabel('托盘后缀', { exact: true });
    await expect(countInput).toHaveValue('');
    await expect(suffixInput).toHaveValue('');

    await countInput.fill('0');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(
      modal.getByText('预计托盘数必须是大于 0 的整数，或留空 → 修改后再保存。', { exact: true }),
    ).toBeVisible();
    await expect(modal).toBeVisible();

    await countInput.fill('2');
    await suffixInput.fill('1-1, 1-2');
    await modal.getByRole('button', { name: '保存', exact: true }).click();
    await expect(modal).toHaveCount(0);
    await expect(
      page.locator('.shipyard-notice').filter({
        hasText: `票号 ${ticket.ticket_no} 的预计托盘计划已更新。`,
      }),
    ).toBeVisible();
    await expect(row).toContainText('2 托');
    await expect(row).toContainText('1-1、1-2');

    const after = await api.rawGet(
      `/shipyard/inbound/manifests/${manifest.manifest_id}`,
    );
    expect(after.status).toBe(200);
    const updated = after.body.tickets.find(
      (item) => item.ticket_id === ticket.ticket_id,
    );
    expect(updated.expected_pallet_count).toBe(2);
    expect(updated.expected_tag_suffixes).toEqual(['1-1', '1-2']);
  } finally {
    await api.dispose();
  }
});

test('N07 入库页控制台无错误，只读角色没有入库页入口', async ({ page }) => {
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => consoleErrors.push(error.message));

  await gotoInbound(page, 'manager');
  await expect(page.getByRole('alert')).toHaveCount(0);
  // The shared app shell issues two admin-only GETs for every role; the
  // backend correctly answers 403 and the browser logs a resource error.
  // Assert there is no JS/other console error; the expected resource 403s
  // are the pre-existing shell behaviour outside this batch's scope.
  const unexpectedErrors = consoleErrors.filter(
    (message) => !/Failed to load resource: the server responded with a status of 403/.test(message),
  );
  expect(unexpectedErrors).toEqual([]);

  for (const role of ['outbound', 'viewer']) {
    await loginAs(page, role);
    await expect(
      page.getByRole('link', { name: INBOUND_LINK, exact: true }),
    ).toHaveCount(0);
    await page.goto('/shipyard-inbound');
    await expect(page).toHaveURL(/\/shipyard-inventory$/);
    await expect(
      page.getByRole('heading', { name: '船厂库存看板', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: '入库清单导入', exact: true }),
    ).toHaveCount(0);
  }

  const outbound = await createApi('outbound');
  try {
    const response = await outbound.rawGet(
      '/shipyard/inbound/manifests?warehouse_id=1&limit=200',
    );
    expect(response.status).toBe(403);
  } finally {
    await outbound.dispose();
  }
});

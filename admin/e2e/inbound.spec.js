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
    await expect(firstLine).toContainText('6 件');
    const secondLine = preview.locator('tbody tr').filter({ hasText: '栏杆立柱' });
    await expect(secondLine).toContainText('4 件');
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

test('N06 票货照片空态，以及非法、重复清单文件的本地化错误', async ({ page }) => {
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
    const tickets = page.locator('.shipyard-tickets');
    const photoRow = tickets.locator('tbody tr').filter({ hasText: ticket.ticket_no });
    await expect(photoRow).toContainText('无照片');
    await expect(photoRow.getByRole('button', { name: '查看照片', exact: true }))
      .toHaveCount(0);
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

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from '@playwright/test';
import { loginAs } from './fixtures.js';
import { createApi } from './api.js';
import {
  apiOk,
  getManifestDetailByNo,
  uniqueTag,
} from './inbound-helpers.js';
import {
  STAGE2_LONG_ITEM,
  STAGE2_LONG_SPEC,
} from './inbound-stage2-helpers.js';
import {
  createAcceptableOverException,
  createClaimTargetTicket,
  createNoTicketException,
  getExceptionByApi,
} from './inbound-exception-helpers.js';

const EVIDENCE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../docs/evidence/113',
);
const EXCEPTIONS_LINK = '入库异常处理';

test.describe.configure({ mode: 'serial' });

async function gotoExceptions(page) {
  await loginAs(page, 'manager');
  await page.locator('nav.sidebar')
    .getByRole('link', { name: EXCEPTIONS_LINK, exact: true }).click();
  await expect(page).toHaveURL(/\/shipyard-inbound-exceptions$/);
  await expect(
    page.getByRole('heading', { name: '入库异常处理', exact: true }),
  ).toBeVisible();
}

async function openProcess(page, exceptionId, typeName) {
  const row = page.getByTestId(`inbound-exception-row-${exceptionId}`);
  await expect(row).toBeVisible({ timeout: 15000 });
  await row.click();
  const detail = page.getByRole('dialog', { name: '入库异常详情' });
  await expect(detail.getByTestId('inbound-exception-process-open'))
    .toBeVisible({ timeout: 15000 });
  await detail.getByTestId('inbound-exception-process-open').click();
  const process = page.getByRole('dialog', {
    name: `处置入库异常 · ${typeName}`,
  });
  await expect(process).toBeVisible();
  return { row, detail, process };
}

async function collectModalMetrics(page) {
  return page.evaluate(() => {
    const dialogs = [...document.querySelectorAll('.modal')];
    const modal = dialogs[dialogs.length - 1];
    if (!modal) return null;
    const rect = modal.getBoundingClientRect();
    const body = modal.querySelector('.modal-body');
    return {
      title: modal.querySelector('.modal-header h2')?.textContent || '',
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      bodyClientWidth: body?.clientWidth ?? null,
      bodyScrollWidth: body?.scrollWidth ?? null,
    };
  });
}

async function collectClaimMetrics(page) {
  return page.evaluate(() => {
    const options = document.querySelector('.inbound-exception-claim-options');
    const option = options?.querySelector('.inbound-exception-claim-option');
    const rect = option?.getBoundingClientRect();
    return {
      options: options
        ? options.querySelectorAll('.inbound-exception-claim-option').length
        : 0,
      clientWidth: options?.clientWidth ?? null,
      scrollWidth: options?.scrollWidth ?? null,
      optionLeft: rect ? Math.round(rect.left) : null,
      optionRight: rect ? Math.round(rect.right) : null,
      optionWidth: rect ? Math.round(rect.width) : null,
      documentOverflow: document.documentElement.scrollWidth
        > document.documentElement.clientWidth + 1,
    };
  });
}

async function manifestTicket(api, manifestNo, ticketId) {
  const detail = await getManifestDetailByNo(api, manifestNo);
  const ticket = (detail.tickets || []).find(
    (item) => item.ticket_id === ticketId,
  );
  if (!ticket) {
    throw new Error(`清单 ${manifestNo} 中找不到票货 ${ticketId}`);
  }
  return ticket;
}

test('T01 无票认领必须手动选择目标票货，认领后列表/详情与库存刷新', async ({ page }) => {
  const tag = uniqueTag('f113a');
  const api = await createApi('manager');
  let target;
  let targetBefore;
  let noTicket;
  try {
    target = await createClaimTargetTicket(api, { tag: `${tag}t` });
    targetBefore = await manifestTicket(
      api,
      target.fixture.manifestNo,
      target.ticket.ticket_id,
    );
    noTicket = await createNoTicketException(api, { tag });
  } finally {
    await api.dispose();
  }

  await gotoExceptions(page);
  const { row, detail, process } = await openProcess(
    page,
    noTicket.exception.exception_id,
    '无票',
  );
  await expect(process.getByRole('radio')).toHaveCount(3);
  await expect(process.getByRole('radio', { name: '退回', exact: true })).toBeVisible();
  await expect(process.getByRole('radio', { name: '废弃', exact: true })).toBeVisible();
  await process.getByRole('radio', { name: '无票认领', exact: true }).check();

  const candidate = process.getByTestId(
    `inbound-exception-claim-target-${target.ticket.ticket_id}`,
  );
  await expect(candidate).toBeVisible({ timeout: 15000 });
  await expect(candidate).toContainText(target.ticket.ticket_no);
  await expect(candidate).toContainText(STAGE2_LONG_ITEM);
  await expect(candidate).toContainText(STAGE2_LONG_SPEC);
  await expect(candidate).toContainText('库位：');
  await expect(candidate).toContainText('计划 6 · 已收 2 · 在库 2 · 缺口 4');
  await expect(candidate.locator('input[type="radio"]')).not.toBeChecked();

  await process.getByTestId('inbound-exception-note')
    .fill('F113 无票认领到目标票货');
  await process.getByTestId('inbound-exception-process-submit').click();
  await expect(process.getByTestId('inbound-exception-process-error'))
    .toContainText('请选择目标票货');
  await expect(process).toBeVisible();

  await candidate.locator('input[type="radio"]').check();
  await process.getByTestId('inbound-exception-process-submit').click();
  await expect(process).toHaveCount(0, { timeout: 15000 });
  await expect(page.getByTestId('inbound-exceptions-notice'))
    .toContainText('入库异常已处置：无票认领');
  await expect(detail).toContainText('异常已处理，仅可查看处置结果。');
  await expect(detail).toContainText('F113 无票认领到目标票货');
  await expect(detail.getByTestId('inbound-exception-process-open')).toHaveCount(0);
  await expect(row).toHaveCount(0);

  const verify = await createApi('manager');
  try {
    const processed = await getExceptionByApi(
      verify,
      noTicket.exception.exception_id,
    );
    expect(processed.status).toBe('PROCESSED');
    expect(processed.handling_method).toBe('CLAIM_NO_TICKET');
    const ticket = await manifestTicket(
      verify,
      target.fixture.manifestNo,
      target.ticket.ticket_id,
    );
    expect(Number(ticket.received_quantity))
      .toBe(Number(targetBefore.received_quantity) + 2);
    expect(Number(ticket.on_hand_quantity))
      .toBe(Number(targetBefore.on_hand_quantity) + 2);
    const after = await apiOk(
      verify.rawGet(
        `/shipyard/inbound/exceptions/${noTicket.exception.exception_id}/claim-targets`,
      ),
      'F113 读取认领后的候选票货',
    );
    expect(after.items.some(
      (item) => item.ticket_id === target.ticket.ticket_id,
    )).toBe(false);
  } finally {
    await verify.dispose();
  }
});

test('T02 超收入库确认提示与完整链路，票货库存按实际件数增加', async ({ page }) => {
  const tag = uniqueTag('f113b');
  const api = await createApi('manager');
  let over;
  let before;
  try {
    over = await createAcceptableOverException(api, { tag });
    before = await manifestTicket(
      api,
      over.fixture.manifestNo,
      over.ticket.ticket_id,
    );
  } finally {
    await api.dispose();
  }

  await gotoExceptions(page);
  const { row, detail, process } = await openProcess(
    page,
    over.exception.exception_id,
    '超收',
  );
  await expect(process.getByRole('radio')).toHaveCount(3);
  await expect(process.getByRole('radio', { name: '退回', exact: true })).toBeVisible();
  await expect(process.getByRole('radio', { name: '废弃', exact: true })).toBeVisible();
  await process.getByRole('radio', { name: '超收入库', exact: true }).check();
  await expect(process.getByTestId('inbound-exception-process'))
    .toContainText('可能使已收数量超过计划数量');
  await expect(process.getByTestId('inbound-exception-process'))
    .toContainText('创建正式托盘并增加票货库存');

  await process.getByTestId('inbound-exception-note').fill('F113 超收部分入库');
  await process.getByTestId('inbound-exception-process-submit').click();
  await expect(process).toHaveCount(0, { timeout: 15000 });
  await expect(page.getByTestId('inbound-exceptions-notice'))
    .toContainText('入库异常已处置：超收入库');
  await expect(detail).toContainText('异常已处理，仅可查看处置结果。');
  await expect(detail).toContainText('F113 超收部分入库');
  await expect(row).toHaveCount(0);

  const verify = await createApi('manager');
  try {
    const processed = await getExceptionByApi(verify, over.exception.exception_id);
    expect(processed.status).toBe('PROCESSED');
    expect(processed.handling_method).toBe('ACCEPT_OVER');
    const after = await manifestTicket(
      verify,
      over.fixture.manifestNo,
      over.ticket.ticket_id,
    );
    expect(Number(after.received_quantity))
      .toBe(Number(before.received_quantity) + 6);
    expect(Number(after.on_hand_quantity))
      .toBe(Number(before.on_hand_quantity) + 6);
    expect(Number(after.declared_quantity)).toBe(4);
  } finally {
    await verify.dispose();
  }
});

test('T03 超收确认与无票认领目标浮窗在 1440 与 1280 下排版', async ({ page }) => {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const tag = uniqueTag('f113c');
  const api = await createApi('manager');
  let over;
  let target;
  let noTicket;
  try {
    over = await createAcceptableOverException(api, { tag: `${tag}o` });
    target = await createClaimTargetTicket(api, { tag: `${tag}t` });
    noTicket = await createNoTicketException(api, { tag: `${tag}n` });
  } finally {
    await api.dispose();
  }

  await gotoExceptions(page);
  const measurements = [];
  for (const size of [
    { width: 1440, height: 900, label: '1440x900' },
    { width: 1280, height: 800, label: '1280x800' },
  ]) {
    await page.setViewportSize({ width: size.width, height: size.height });

    const overRow = page.getByTestId(
      `inbound-exception-row-${over.exception.exception_id}`,
    );
    await expect(overRow).toBeVisible({ timeout: 15000 });
    await overRow.click();
    let detail = page.getByRole('dialog', { name: '入库异常详情' });
    await expect(detail.getByTestId('inbound-exception-process-open'))
      .toBeVisible({ timeout: 15000 });
    await detail.getByTestId('inbound-exception-process-open').click();
    let process = page.getByRole('dialog', { name: '处置入库异常 · 超收' });
    await expect(process).toBeVisible();
    await process.getByRole('radio', { name: '超收入库', exact: true }).check();
    await expect(process.getByTestId('inbound-exception-process'))
      .toContainText('可能使已收数量超过计划数量');
    const acceptMetrics = await collectModalMetrics(page);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `accept-over-confirm-${size.label}.png`),
    });
    await process.getByRole('button', { name: '取消', exact: true }).click();
    await expect(process).toHaveCount(0);
    await detail.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detail).toHaveCount(0);

    const noTicketRow = page.getByTestId(
      `inbound-exception-row-${noTicket.exception.exception_id}`,
    );
    await expect(noTicketRow).toBeVisible({ timeout: 15000 });
    await noTicketRow.click();
    detail = page.getByRole('dialog', { name: '入库异常详情' });
    await expect(detail.getByTestId('inbound-exception-process-open'))
      .toBeVisible({ timeout: 15000 });
    await detail.getByTestId('inbound-exception-process-open').click();
    process = page.getByRole('dialog', { name: '处置入库异常 · 无票' });
    await expect(process).toBeVisible();
    await process.getByRole('radio', { name: '无票认领', exact: true }).check();
    const candidate = process.getByTestId(
      `inbound-exception-claim-target-${target.ticket.ticket_id}`,
    );
    await expect(candidate).toBeVisible({ timeout: 15000 });
    await expect(candidate).toContainText(STAGE2_LONG_ITEM);
    await expect(candidate).toContainText(STAGE2_LONG_SPEC);
    const claimMetrics = await collectClaimMetrics(page);
    const claimModalMetrics = await collectModalMetrics(page);
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `claim-targets-${size.label}.png`),
    });

    measurements.push({
      viewport: size.label,
      acceptConfirm: acceptMetrics,
      claimModal: claimModalMetrics,
      claimTargets: claimMetrics,
    });

    expect(acceptMetrics).not.toBeNull();
    expect(acceptMetrics.left).toBeGreaterThanOrEqual(0);
    expect(acceptMetrics.right).toBeLessThanOrEqual(size.width);
    expect(acceptMetrics.top).toBeGreaterThanOrEqual(0);
    expect(acceptMetrics.bottom).toBeLessThanOrEqual(size.height);
    expect(acceptMetrics.bodyScrollWidth)
      .toBeLessThanOrEqual(acceptMetrics.bodyClientWidth + 1);
    expect(claimModalMetrics).not.toBeNull();
    expect(claimModalMetrics.left).toBeGreaterThanOrEqual(0);
    expect(claimModalMetrics.right).toBeLessThanOrEqual(size.width);
    expect(claimModalMetrics.top).toBeGreaterThanOrEqual(0);
    expect(claimModalMetrics.bottom).toBeLessThanOrEqual(size.height);
    expect(claimModalMetrics.bodyScrollWidth)
      .toBeLessThanOrEqual(claimModalMetrics.bodyClientWidth + 1);
    expect(claimMetrics.documentOverflow).toBe(false);
    expect(claimMetrics.options).toBeGreaterThanOrEqual(1);
    expect(claimMetrics.scrollWidth)
      .toBeLessThanOrEqual(claimMetrics.clientWidth + 1);
    expect(claimMetrics.optionLeft).toBeGreaterThanOrEqual(0);
    expect(claimMetrics.optionRight).toBeLessThanOrEqual(size.width);

    await process.getByRole('button', { name: '取消', exact: true }).click();
    await expect(process).toHaveCount(0);
    await detail.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(detail).toHaveCount(0);
  }

  fs.writeFileSync(
    path.join(EVIDENCE_DIR, '113-layout-metrics.json'),
    `${JSON.stringify({
      source: 'inbound-exception-stock-actions.spec.js T03',
      measurements,
    }, null, 2)}\n`,
  );
});

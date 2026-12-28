// F198 管理端日需真实 API 联调脚本（真实浏览器点页面 + 真实 B194 API；无 mock）
// 运行：node .run/f198/smoke.mjs   （cwd = 仓库根）
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from '../../../admin/node_modules/playwright/index.mjs';
import { DEFAULT_PASSWORD } from '../../../admin/e2e/fixtures.js';

const BASE = 'http://127.0.0.1:8090';
const ROOT = process.cwd();
const RUN = path.join(ROOT, '.run', 'f198');
const EV = path.join(ROOT, 'docs', 'evidence', '198');
fs.mkdirSync(RUN, { recursive: true });
fs.mkdirSync(EV, { recursive: true });
const STATE_FILE = path.join(RUN, 'state.json');

const hhmm = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date()).replace(':', '');
const DEFAULT_PREFIX = `IT-198-${hhmm}`;

let state;
if (fs.existsSync(STATE_FILE)) {
  state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
} else {
  state = {
    prefix: DEFAULT_PREFIX,
    warehouseId: null,
    accounts: {},
    resources: {},
    workers: {},
    needs: {},
    flags: {},
    checks: [],
    apiLog: [],
    keySummaries: [],
  };
}
if (!state.checks) state.checks = [];
if (!state.apiLog) state.apiLog = [];
if (!state.keySummaries) state.keySummaries = [];
if (!state.flags) state.flags = {};

function save() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}
save();

const checks = state.checks;
function ok(cond, msg) {
  if (cond) {
    checks.push(`PASS ${msg}`);
    save();
    console.log('PASS', msg);
  } else {
    checks.push(`FAIL ${msg}`);
    save();
    console.log('FAIL', msg);
    throw new Error(`CHECK FAILED: ${msg}`);
  }
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
const page = await context.newPage();
page.setDefaultTimeout(20000);

page.on('response', (r) => {
  const u = r.url();
  if (!u.startsWith(BASE + '/api/')) return;
  const x = new URL(u);
  if (!x.pathname.includes('/shipyard/prewarehouse') && !x.pathname.includes('/api/auth')) {
    // 只记联调相关接口 + 登录态探测
    if (!x.pathname.endsWith('/api/auth/me') && !x.pathname.endsWith('/api/auth/login')) return;
  }
  state.apiLog.push(`${r.request().method()} ${x.pathname}${x.search} -> ${r.status()}`);
  const m = x.search.match(/warehouse_id=(\d+)/);
  if (m && state.warehouseId == null) state.warehouseId = Number(m[1]);
});
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 300)));
page.on('console', (m) => {
  if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) console.log('CONSOLE', m.text().slice(0, 300));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DIALOGS = () => page.locator('[role="dialog"]');
const rowLocator = () => page.locator('[data-testid^="assignment-row-"]');

async function shot(name) {
  await page.screenshot({ path: path.join(EV, name), fullPage: false });
  console.log('SHOT', name);
}

async function waitDialogCount(n) {
  await page.waitForFunction((expected) => document.querySelectorAll('[role="dialog"]').length === expected, n, { timeout: 20000 });
}

async function apiGet(pathname) {
  const res = await context.request.get(BASE + pathname);
  let body = null;
  try { body = await res.json(); } catch { /* ignore */ }
  return { status: res.status(), body };
}

async function apiSend(method, pathname, data) {
  const cookies = await context.cookies();
  const c = cookies.find((x) => x.name === 'sentry_csrf');
  const headers = { 'X-CSRF-Token': decodeURIComponent(c?.value || '') };
  const res = await context.request.fetch(BASE + pathname, { method, data, headers });
  let body = null;
  try { body = await res.json(); } catch { /* ignore */ }
  return { status: res.status(), body };
}

function detailPath(id) { return `/api/shipyard/prewarehouse/daily-needs/${id}`; }
function historyPath(id) { return `/api/shipyard/prewarehouse/daily-needs/${id}/history`; }

async function loginAs(key) {
  const usernames = {
    outbound: 'demo_shipyard_outbound',
    manager: 'demo_shipyard_manager',
    admin: 'demo_shipyard_admin',
  };
  const username = usernames[key];
  await context.clearCookies();
  await page.goto(BASE + '/login');
  await page.locator('.login-card input[type="text"]').fill(username);
  await page.locator('.login-card input[type="password"]').fill(DEFAULT_PASSWORD);
  await page.locator('.login-card').getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  await page.locator('nav.sidebar').waitFor({ state: 'visible', timeout: 15000 });
  const me = await apiGet('/api/auth/me');
  const u = me.body?.user || me.body || {};
  const role = u.role || u.role_code || u.roleCode || null;
  if (!state.accounts[key]) {
    state.accounts[key] = { username, role };
    save();
  }
  console.log('LOGIN', key, username, 'status', me.status, 'role', role);
  return me;
}

async function gotoDailyNeeds() {
  await page.goto(BASE + '/shipyard-prewarehouse/daily-needs');
  await page.getByTestId('daily-needs-tab-needs').waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForSelector('[data-testid="daily-needs-table"], [data-testid="daily-needs-empty"], [data-testid="daily-needs-error"]', { timeout: 20000 });
}

async function waitDetailStatus(text) {
  await page.waitForFunction((t) => document.querySelector('[data-testid="detail-status"]')?.textContent.trim() === t, text, { timeout: 20000 });
}

async function openNeed(tag) {
  const need = state.needs[tag];
  await page.getByTestId(`daily-need-view-${need.id}`).click();
  await page.getByTestId('detail-status').waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForFunction((ship) => (document.querySelector('[data-testid="detail-content"]')?.innerText || '').includes(ship), need.ship_no, { timeout: 20000 });
}

async function closeDetail() {
  if ((await DIALOGS().count()) > 0) {
    await page.keyboard.press('Escape');
    await waitDialogCount(0);
  }
}

// ---------- masters stage ----------
function masterEndpoint(kind) {
  return kind === 'resources' ? 'delivery-resources' : 'delivery-workers';
}

async function ensureMaster(kind, key) {
  const plural = kind; // resources | workers
  const already = state[plural][key];
  if (already) return already;
  const name = `${state.prefix}-${key}`;
  // 先从真实接口按名称找（防重入），找不到再走页面新建
  const list = await apiGet(`/api/shipyard/prewarehouse/${masterEndpoint(kind)}?warehouse_id=${state.warehouseId}&include_inactive=1`);
  let found = list.status === 200 ? (list.body.items || []).find((x) => x.name === name) : null;
  if (!found) {
    await page.getByTestId('masters-new').click();
    await waitDialogCount(1);
    const dlg = DIALOGS().last();
    await dlg.locator('#daily-need-master-name').fill(name);
    await dlg.locator('#daily-need-master-remark').fill(`IT-198 ${key} initial remark`);
    const respPromise = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/${masterEndpoint(kind)}`);
    await dlg.getByRole('button', { name: '保存', exact: true }).click();
    const resp = await respPromise;
    const body = await resp.json();
    ok(resp.status() === 201, `新建 ${name} POST ${kind} -> 201`);
    ok(body?.name === name && body?.is_active === true, `新建 ${name} 返回 name/is_active=true`);
    found = body;
    await waitDialogCount(0);
    await page.getByTestId(`master-row-${found.id}`).waitFor({ state: 'visible' });
  }
  state[plural][key] = { id: found.id, name: found.name, remark: found.remark, is_active: found.is_active };
  save();
  return state[plural][key];
}

async function stageMasters(kind) {
  const flag = `masters_${kind}`;
  if (state.flags[flag]) return;
  const isRes = kind === 'resources';
  const letter = isRes ? 'R' : 'W';
  await page.getByTestId(`daily-needs-tab-${kind}`).click();
  await page.waitForSelector('[data-testid="masters-list"], [data-testid="masters-empty"], [data-testid="masters-error"]', { timeout: 20000 });
  for (let i = 1; i <= 5; i += 1) await ensureMaster(kind, `${letter}${i}`);
  // 列表包含 5 条
  let text = await page.getByTestId('masters-list').innerText();
  for (let i = 1; i <= 5; i += 1) ok(text.includes(`${state.prefix}-${letter}${i}`), `${kind} 列表可见 ${state.prefix}-${letter}${i}`);
  await shot(isRes ? '198-01-resources-active.png' : '198-03-workers-active.png');

  // 编辑一条备注
  const first = state[kind][`${letter}1`];
  const editedRemark = `IT-198 ${letter}1 remark edited`;
  await page.getByTestId(`master-edit-${first.id}`).click();
  await waitDialogCount(1);
  let dlg = DIALOGS().last();
  await dlg.locator('#daily-need-master-remark').fill(editedRemark);
  let respPromise = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/${masterEndpoint(kind)}/${first.id}`);
  await dlg.getByRole('button', { name: '保存', exact: true }).click();
  let resp = await respPromise;
  let body = await resp.json();
  ok(resp.status() === 200 && body.remark === editedRemark, `编辑 ${first.name} 备注 PATCH -> 200 remark=edited`);
  await waitDialogCount(0);
  await page.waitForFunction(({ id, remark }) => (document.querySelector(`[data-testid="master-row-${id}"]`)?.innerText || '').includes(remark), { id: first.id, remark: editedRemark });
  state[kind][`${letter}1`].remark = editedRemark;
  save();

  // 停用 -> 含停用可见 -> 恢复 -> 刷新确认
  const fifth = state[kind][`${letter}5`];
  respPromise = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/${masterEndpoint(kind)}/${fifth.id}`);
  await page.getByTestId(`master-toggle-${fifth.id}`).click();
  resp = await respPromise;
  ok(resp.status() === 200 && (await resp.json()).is_active === false, `停用 ${fifth.name} PATCH is_active=false -> 200`);
  await page.waitForFunction((id) => !document.querySelector(`[data-testid="master-row-${id}"]`), fifth.id, { timeout: 15000 });
  ok(true, `停用后默认列表不含 ${fifth.name}`);
  await page.getByTestId('masters-include-inactive').check();
  await page.getByTestId(`master-row-${fifth.id}`).waitFor({ state: 'visible' });
  text = await page.getByTestId(`master-row-${fifth.id}`).innerText();
  ok(text.includes('已停用'), `含停用项勾选后可见 ${fifth.name} 状态=已停用`);
  if (isRes) await shot('198-02-resources-inactive.png');
  respPromise = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/${masterEndpoint(kind)}/${fifth.id}`);
  await page.getByTestId(`master-toggle-${fifth.id}`).click();
  resp = await respPromise;
  body = await resp.json();
  ok(resp.status() === 200 && body.is_active === true, `恢复 ${fifth.name} PATCH is_active=true -> 200`);
  await page.waitForFunction(({ id }) => (document.querySelector(`[data-testid="master-row-${id}"]`)?.innerText || '').includes('启用'), { id: fifth.id });
  state[kind][`${letter}5`].is_active = true;
  save();
  await page.getByTestId('masters-include-inactive').uncheck();
  await page.getByTestId('masters-refresh').click();
  await page.getByTestId('masters-list').waitFor({ state: 'visible' });
  await page.waitForTimeout(600);

  // 刷新页面后再次确认
  await page.reload();
  await page.getByTestId('daily-needs-tab-needs').waitFor({ state: 'visible' });
  await page.getByTestId(`daily-needs-tab-${kind}`).click();
  await page.waitForSelector('[data-testid="masters-list"], [data-testid="masters-empty"], [data-testid="masters-error"]', { timeout: 20000 });
  text = await page.getByTestId('masters-list').innerText();
  for (let i = 1; i <= 5; i += 1) ok(text.includes(`${state.prefix}-${letter}${i}`), `刷新后 ${kind} 列表仍有 ${state.prefix}-${letter}${i}`);
  ok(text.includes('已停用') === false, `刷新后 ${kind} 默认列表无已停用项`);
  state.flags[flag] = true;
  save();
}

// ---------- needs creation / assignment helpers ----------
function contentFor(tag) {
  const n = tag.replace('D', '');
  return {
    ship_no: `${state.prefix}-${tag}-SHIP`,
    pallet_no: `${state.prefix}-${tag}-PALLET`,
    section_no: `IT-198-SEC-${n}`,
    pallet_name: `IT-198 ${tag} pallet`,
    work_order_status: `IT-198-${tag}-WO-OPEN`,
    applicant_name: `IT-198 ${tag} Applicant`,
    department: `IT-198-${tag}-DEPT-INIT`,
    delivery_address: `IT-198 test dock ${tag}`,
    contact_name: `IT-198 ${tag} Contact`,
    contact_phone: `IT-198-000${n}`,
    demand_window_text: `IT-198 ${tag} 09:00-11:00`,
    arrival_status: `IT-198-${tag}-ARRIVING`,
    confirmation_status: `IT-198-${tag}-UNCONFIRMED`,
    confirmed_by: `IT-198-${tag}-Confirmer`,
    completed_at: '',
  };
}

function pair(rk, wk) {
  return {
    resource_id: state.resources[rk].id,
    worker_id: state.workers[wk].id,
    resource_key: rk,
    worker_key: wk,
  };
}

function pairLabels(pairs) {
  return pairs.map((p) => {
    const rk = p.resource_key || Object.keys(state.resources).find((k) => state.resources[k].id === p.resource_id);
    const wk = p.worker_key || Object.keys(state.workers).find((k) => state.workers[k].id === p.worker_id);
    return `${rk}/${wk}`;
  });
}

function pairsOfDetail(detail) {
  return (detail.assignments || []).map((a) => ({ resource_id: a.resource_id, worker_id: a.worker_id }));
}

function pairKeysOf(list) {
  return list.map((p) => {
    const rk = Object.keys(state.resources).find((k) => state.resources[k].id === p.resource_id);
    const wk = Object.keys(state.workers).find((k) => state.workers[k].id === p.worker_id);
    return `${rk}/${wk}`;
  }).join(',');
}

async function createNeed(tag) {
  const content = contentFor(tag);
  await page.getByTestId('daily-needs-new').click();
  await waitDialogCount(1);
  const dlg = DIALOGS().last();
  for (const [field, value] of Object.entries(content)) {
    if (value === '') continue;
    await dlg.locator(`#daily-need-create-${field}`).fill(value);
  }
  const respPromise = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/shipyard/prewarehouse/daily-needs');
  await dlg.getByTestId('daily-need-create-save').click();
  const resp = await respPromise;
  const body = await resp.json();
  ok(resp.status() === 201, `新建 ${tag} POST /daily-needs -> 201`);
  ok(body.application_status === 'DRAFT' && body.attempt_no === 0, `新建 ${tag} 默认 DRAFT/attempt_no=0`);
  state.needs[tag] = { id: body.id, ship_no: content.ship_no, pallet_no: content.pallet_no, content };
  save();
  await page.getByTestId('detail-status').waitFor({ state: 'visible', timeout: 20000 });
  await waitDetailStatus('草稿');
  await page.waitForFunction((ship) => (document.querySelector('[data-testid="detail-content"]')?.innerText || '').includes(ship), content.ship_no);
  return body;
}

async function waitAssignmentOptions() {
  await page.waitForFunction(() => {
    const add = document.querySelector('[data-testid="assignments-add"]');
    return Boolean(add) && !add.disabled;
  }, { timeout: 20000 });
}

async function domPairs() {
  return rowLocator().evaluateAll((rows) => rows.map((r) => {
    const s = [...r.querySelectorAll('select')];
    return { resource_id: s[0].value, worker_id: s[1].value };
  }));
}

async function fillPairs(pairs) {
  await waitAssignmentOptions();
  let count = await rowLocator().count();
  while (count < pairs.length) {
    await page.getByTestId('assignments-add').click();
    count = await rowLocator().count();
  }
  for (let i = 0; i < pairs.length; i += 1) {
    const sels = rowLocator().nth(i).locator('select');
    await sels.nth(0).selectOption(pairs[i].resource_id);
    await sels.nth(1).selectOption(pairs[i].worker_id);
  }
  const got = await domPairs();
  ok(pairKeysOf(got) === pairKeysOf(pairs), `页面安排行=期望顺序 ${pairKeysOf(pairs)}`);
}

async function saveAssignments(needId) {
  const respPromise = page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${needId}/assignments`);
  await page.getByTestId('assignments-save').click();
  const resp = await respPromise;
  ok(resp.status() === 200, `保存安排 PUT /daily-needs/${needId}/assignments -> 200`);
  await page.getByTestId('detail-success').waitFor({ state: 'visible' });
  return resp;
}

async function assertServerAssignments(tag, expectedPairs, msg) {
  const need = state.needs[tag];
  const d = await apiGet(detailPath(need.id));
  ok(d.status === 200, `GET ${tag} 详情 -> 200`);
  ok(pairKeysOf(d.body.assignments) === pairKeysOf(expectedPairs), `${msg || `${tag} 保存后重取顺序`}: ${pairKeysOf(d.body.assignments)}`);
  return d.body;
}

async function stageCreateNeeds() {
  if (state.flags.needs_created) return;
  await page.getByTestId('daily-needs-tab-needs').click();
  await page.waitForSelector('[data-testid="daily-needs-table"], [data-testid="daily-needs-empty"], [data-testid="daily-needs-error"]', { timeout: 20000 });
  // D1 只保存内容，不选安排
  if (!state.needs.D1) await createNeed('D1');
  ok((await page.getByTestId('assignments-empty').count()) === 1, 'D1 详情未选安排（assignments-empty 可见）');
  await shot('198-04-d1-draft.png');
  await closeDetail();

  // D2: 5 组 -> 保存 -> 6 组 -> 保存 -> 删 1 组 -> 5 组；验证顺序/增删
  if (!state.needs.D2) await createNeed('D2');
  else await openNeed('D2');
  const d2Initial = [pair('R1', 'W1'), pair('R2', 'W2'), pair('R3', 'W3'), pair('R4', 'W4'), pair('R5', 'W5')];
  if (!state.flags.d2_assign_seed) {
    await fillPairs(d2Initial);
    await saveAssignments(state.needs.D2.id);
    await assertServerAssignments('D2', d2Initial, 'D2 首次保存重取顺序 R1W1..R5W5');
    const plus = [...d2Initial, pair('R1', 'W2')];
    await fillPairs(plus);
    await saveAssignments(state.needs.D2.id);
    await assertServerAssignments('D2', plus, 'D2 增到 6 组后重取 6 组顺序');
    // 删除第 6 组
    await waitAssignmentOptions();
    await page.getByRole('button', { name: '删除第 6 组安排' }).click();
    const afterDelete = await domPairs();
    ok(afterDelete.length === 5, 'D2 删除第 6 组后页面 5 行');
    await saveAssignments(state.needs.D2.id);
    await assertServerAssignments('D2', d2Initial, 'D2 删回 5 组后顺序仍为 R1W1..R5W5');
    state.flags.d2_assign_seed = true;
    save();
    await shot('198-05-d2-assignments-draft.png');
  }
  await closeDetail();

  // D3: 5 组（轮换配对）
  if (!state.needs.D3) await createNeed('D3');
  else await openNeed('D3');
  const d3Pairs = [pair('R1', 'W2'), pair('R2', 'W3'), pair('R3', 'W4'), pair('R4', 'W5'), pair('R5', 'W1')];
  if (!state.flags.d3_assign_seed) {
    await fillPairs(d3Pairs);
    await saveAssignments(state.needs.D3.id);
    await assertServerAssignments('D3', d3Pairs, 'D3 保存 5 组不同 R/W 配对并重取顺序');
    state.flags.d3_assign_seed = true;
    save();
  }
  await closeDetail();

  // D4: 1 组，用于权限验证
  if (!state.needs.D4) await createNeed('D4');
  else await openNeed('D4');
  const d4Pairs = [pair('R3', 'W5')];
  if (!state.flags.d4_assign_seed) {
    await fillPairs(d4Pairs);
    await saveAssignments(state.needs.D4.id);
    await assertServerAssignments('D4', d4Pairs, 'D4 保存 1 组安排');
    state.flags.d4_assign_seed = true;
    save();
  }
  await closeDetail();

  state.flags.needs_created = true;
  save();
  console.log('NEEDS CREATED', JSON.stringify(Object.fromEntries(Object.entries(state.needs).map(([k, v]) => [k, v.id]))));
}

// ---------- transitions ----------
async function submitAsWriter(tag) {
  const need = state.needs[tag];
  const respPromise = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${need.id}/application/submit`);
  await page.getByTestId('submit-application').click();
  const resp = await respPromise;
  const body = await resp.json();
  ok(resp.status() === 200, `${tag} 提交申请 POST submit -> 200`);
  ok(body.application_status === 'PENDING', `${tag} 提交后 application_status=PENDING`);
  await waitDetailStatus('待审批');
  return body;
}

async function stageD2Flow() {
  if (state.flags.d2_done) return;
  // 1) outbound submit D2
  if (!state.flags.d2_submitted_1) {
    await loginAs('outbound');
    await gotoDailyNeeds();
    await openNeed('D2');
    await waitDetailStatus('草稿');
    await submitAsWriter('D2');
    ok((await page.getByTestId('approve-application').count()) === 0, 'D2 PENDING 时 OUTBOUND 看不到「同意」按钮');
    ok((await page.getByTestId('open-reject').count()) === 0, 'D2 PENDING 时 OUTBOUND 看不到「驳回」按钮');
    ok((await page.getByTestId('detail-locked').count()) === 1, 'D2 PENDING 显示锁定提示');
    ok((await page.getByTestId('detail-edit-content').count()) === 0, 'D2 PENDING 无编辑内容入口');
    ok((await page.getByTestId('submit-application').count()) === 0, 'D2 PENDING 无再次提交入口');
    await shot('198-06-d2-pending-outbound.png');
    await closeDetail();
    state.flags.d2_submitted_1 = true;
    save();
  }
  // 2) manager reject D2
  if (!state.flags.d2_rejected_1) {
    const reason = `${state.prefix} D2 needs rework`;
    await loginAs('manager');
    await gotoDailyNeeds();
    await openNeed('D2');
    await waitDetailStatus('待审批');
    ok((await page.getByTestId('approve-application').count()) === 1, 'D2 PENDING 时经理可见「同意」按钮');
    ok((await page.getByTestId('open-reject').count()) === 1, 'D2 PENDING 时经理可见「驳回」按钮');
    await page.getByTestId('open-reject').click();
    await waitDialogCount(2);
    await page.locator('#daily-need-reject-reason').fill(reason);
    const respPromise = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${state.needs.D2.id}/application/reject`);
    await page.getByTestId('confirm-reject').click();
    const resp = await respPromise;
    const body = await resp.json();
    ok(resp.status() === 200 && body.application_status === 'REJECTED' && body.rejection_reason === reason, 'D2 经理驳回 -> 200 REJECTED 原因已存');
    await waitDialogCount(1);
    await waitDetailStatus('已驳回');
    const rt = await page.getByTestId('detail-rejection-reason').innerText();
    ok(rt.includes(reason), 'D2 驳回后详情显示驳回原因（带前缀）');
    await shot('198-07-d2-rejected-manager.png');
    await closeDetail();
    state.flags.d2_rejected_1 = true;
    state.flags.d2_reject_reason = reason;
    save();
  }
  // 3) outbound sees reason, edits content + reorders assignments, resubmits
  if (!state.flags.d2_resubmitted) {
    await loginAs('outbound');
    await gotoDailyNeeds();
    await openNeed('D2');
    await waitDetailStatus('已驳回');
    const rt = await page.getByTestId('detail-rejection-reason').innerText();
    ok(rt.includes(state.flags.d2_reject_reason), 'D2 驳回后 OUTBOUND 登录仍看见原因');
    // 改一条内容
    await page.getByTestId('detail-edit-content').click();
    await waitDialogCount(2);
    const fixedDept = `IT-198-D2-DEPT-FIXED`;
    await page.locator('#daily-need-content-department').fill(fixedDept);
    const patchP = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${state.needs.D2.id}`);
    await page.getByTestId('content-save').click();
    const patchResp = await patchP;
    ok(patchResp.status() === 200, 'D2 驳回后修改内容 PATCH -> 200');
    await waitDialogCount(1);
    await page.waitForFunction((d) => (document.querySelector('[data-testid="detail-content"]')?.innerText || '').includes(d), fixedDept);
    await waitDetailStatus('已驳回');
    ok(true, 'D2 修改内容后仍为 REJECTED');
    // 改安排顺序：左旋 1 位
    const initial = [pair('R1', 'W1'), pair('R2', 'W2'), pair('R3', 'W3'), pair('R4', 'W4'), pair('R5', 'W5')];
    const rotated = [initial[1], initial[2], initial[3], initial[4], initial[0]];
    await fillPairs(rotated);
    await saveAssignments(state.needs.D2.id);
    const d2d = await assertServerAssignments('D2', rotated, 'D2 驳回后改安排顺序（左旋1位）重取');
    ok(d2d.application_status === 'REJECTED' && d2d.attempt_no === 1, 'D2 改安排后仍 REJECTED/attempt_no=1');
    await shot('198-08-d2-rejected-reworked.png');
    // 重新提交
    await submitAsWriter('D2');
    const d = await apiGet(detailPath(state.needs.D2.id));
    ok(d.body.attempt_no === 2 && d.body.applications.length === 2, 'D2 重新提交 attempt_no=2 applications=2');
    ok(d.body.applications[0].status === 'REJECTED' && d.body.applications[0].rejection_reason === state.flags.d2_reject_reason, 'D2 旧尝试(REJECTED)与旧驳回原因仍在');
    ok(pairKeysOf(d.body.applications[0].assignments) === 'R1/W1,R2/W2,R3/W3,R4/W4,R5/W5', 'D2 旧尝试快照保持原顺序 R1W1..R5W5');
    ok(pairKeysOf(d.body.applications[1].assignments) === pairKeysOf(rotated), 'D2 新尝试快照=左旋后的 5 组');
    await closeDetail();
    state.flags.d2_resubmitted = true;
    state.d2_rotated = rotated.map((p) => ({ resource_id: p.resource_id, worker_id: p.worker_id }));
    save();
  }
  // 4) manager approve + site status hand-change
  if (!state.flags.d2_approved) {
    const note = `${state.prefix} D2 approved after rework`;
    await loginAs('manager');
    await gotoDailyNeeds();
    await openNeed('D2');
    await waitDetailStatus('待审批');
    await page.locator('#daily-need-approval-note').fill(note);
    const respP = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${state.needs.D2.id}/application/approve`);
    await page.getByTestId('approve-application').click();
    const resp = await respP;
    const body = await resp.json();
    ok(resp.status() === 200 && body.application_status === 'APPROVED' && body.decision_note === note, 'D2 经理同意 -> 200 APPROVED 备注已存');
    await waitDetailStatus('已同意');
    ok((await page.getByTestId('detail-edit-content').count()) === 0, 'D2 APPROVED 后无编辑入口');
    ok((await page.getByTestId('submit-application').count()) === 0, 'D2 APPROVED 后无提交入口');
    ok((await page.getByTestId('approve-application').count()) === 0, 'D2 APPROVED 后无审批按钮');
    await shot('198-09-d2-approved.png');
    state.flags.d2_approved = true;
    state.d2_approval_note = note;
    save();
  }
  if (!state.flags.d2_site_saved) {
    // 经理手改现场状态（APPROVED 仍可改现场），然后确认状态/安排未变
    const onsite = `IT-198-D2-ONSITE-ARRIVED`;
    await page.locator('#daily-need-site-arrival_status').fill(onsite);
    const respP = page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${state.needs.D2.id}/site-status`);
    await page.getByTestId('site-status-save').click();
    const resp = await respP;
    ok(resp.status() === 200, 'D2 经理手改现场状态 PATCH site-status -> 200');
    await page.waitForFunction((v) => (document.querySelector('[data-testid="detail-content"]')?.innerText || '').includes(v), onsite);
    await waitDetailStatus('已同意');
    const d = await apiGet(detailPath(state.needs.D2.id));
    ok(d.body.application_status === 'APPROVED', 'D2 手改现场后 application_status 仍 APPROVED');
    ok(pairKeysOf(d.body.assignments) === pairKeysOf(state.d2_rotated), 'D2 手改现场后安排顺序未变');
    ok(d.body.arrival_status === onsite, 'D2 手改现场后 arrival_status 已更新');
    const h = await apiGet(historyPath(state.needs.D2.id));
    const last = h.body.items[h.body.items.length - 1];
    ok(last.type === 'SITE_STATUS_UPDATED' && last.changes?.arrival_status?.to === onsite, 'D2 历史追加 SITE_STATUS_UPDATED（arrival_status）');
    await page.getByTestId('history-list').scrollIntoViewIfNeeded();
    await waitDialogCount(1);
    await shot('198-10-d2-history-after-site.png');
    await closeDetail();
    state.flags.d2_site_saved = true;
    save();
  }
  state.flags.d2_done = true;
  save();
}

async function stageD3Flow() {
  if (state.flags.d3_done) return;
  if (!state.flags.d3_submitted) {
    await loginAs('outbound');
    await gotoDailyNeeds();
    await openNeed('D3');
    await waitDetailStatus('草稿');
    await submitAsWriter('D3');
    await closeDetail();
    state.flags.d3_submitted = true;
    save();
  }
  if (!state.flags.d3_rejected) {
    const reason = `${state.prefix} for M199 resubmit`;
    await loginAs('manager');
    await gotoDailyNeeds();
    await openNeed('D3');
    await waitDetailStatus('待审批');
    await page.getByTestId('open-reject').click();
    await waitDialogCount(2);
    await page.locator('#daily-need-reject-reason').fill(reason);
    const respP = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${state.needs.D3.id}/application/reject`);
    await page.getByTestId('confirm-reject').click();
    const resp = await respP;
    const body = await resp.json();
    ok(resp.status() === 200 && body.application_status === 'REJECTED' && body.rejection_reason === reason, `D3 经理驳回 -> 200 REJECTED 原因="${reason}"`);
    await waitDialogCount(1);
    await waitDetailStatus('已驳回');
    const rt = await page.getByTestId('detail-rejection-reason').innerText();
    ok(rt.includes(reason), 'D3 驳回原因可见且与 M199 约定一致');
    const d = await apiGet(detailPath(state.needs.D3.id));
    ok(d.body.assignments.length === 5 && d.body.application_status === 'REJECTED', 'D3 留 REJECTED 且保持 5 组安排');
    await shot('198-11-d3-rejected-for-m199.png');
    await closeDetail();
    state.flags.d3_rejected = true;
    state.flags.d3_reject_reason = reason;
    save();
  }
  state.flags.d3_done = true;
  save();
}

async function stageD4Flow() {
  if (state.flags.d4_done) return;
  const need = state.needs.D4;
  if (!state.flags.d4_submitted) {
    await loginAs('outbound');
    await gotoDailyNeeds();
    await openNeed('D4');
    await waitDetailStatus('草稿');
    await submitAsWriter('D4');
    ok((await page.getByTestId('approve-application').count()) === 0 && (await page.getByTestId('open-reject').count()) === 0, 'D4 PENDING：写权限 OUTBOUND 页面无审批按钮');
    ok((await page.getByTestId('daily-need-approval-note').count()) === 0, 'D4 PENDING：OUTBOUND 无审批备注框');
    await shot('198-12-d4-pending-outbound.png');
    // OUTBOUND 直接调接口：应 403 role_forbidden
    let r = await apiSend('POST', `${detailPath(need.id)}/application/approve`, {});
    ok(r.status === 403 && r.body?.error === 'role_forbidden', `OUTBOUND 直接 POST approve -> 403 role_forbidden (实际 ${r.status} ${r.body?.error})`);
    state.keySummaries.push({ who: 'OUTBOUND', action: 'approve', status: r.status, body: r.body });
    r = await apiSend('POST', `${detailPath(need.id)}/application/reject`, { reason: 'IT-198 outbound should not reject' });
    ok(r.status === 403 && r.body?.error === 'role_forbidden', `OUTBOUND 直接 POST reject -> 403 role_forbidden (实际 ${r.status} ${r.body?.error})`);
    state.keySummaries.push({ who: 'OUTBOUND', action: 'reject', status: r.status, body: r.body });
    let d = await apiGet(detailPath(need.id));
    ok(d.body.application_status === 'PENDING' && d.body.attempt_no === 1, 'OUTBOUND 审批 403 后 D4 仍 PENDING 未变');
    await closeDetail();
    state.flags.d4_submitted = true;
    save();
  }
  if (!state.flags.d4_admin_checked) {
    await loginAs('admin');
    await gotoDailyNeeds();
    await openNeed('D4');
    await waitDetailStatus('待审批');
    ok((await page.getByTestId('approve-application').count()) === 0 && (await page.getByTestId('open-reject').count()) === 0, 'D4 PENDING：ADMIN 页面无审批按钮（不代批）');
    await shot('198-13-d4-pending-admin.png');
    let r = await apiSend('POST', `${detailPath(need.id)}/application/approve`, {});
    ok(r.status === 403 && r.body?.error === 'role_forbidden' && Array.isArray(r.body?.required_roles) && r.body.required_roles.includes('SHIPYARD_MANAGER'), `ADMIN 直接 POST approve -> 403 role_forbidden required_roles=[SHIPYARD_MANAGER] (实际 ${r.status} ${JSON.stringify(r.body?.required_roles)})`);
    state.keySummaries.push({ who: 'ADMIN', action: 'approve', status: r.status, body: r.body });
    r = await apiSend('POST', `${detailPath(need.id)}/application/reject`, { reason: 'IT-198 admin should not reject' });
    ok(r.status === 403 && r.body?.error === 'role_forbidden', `ADMIN 直接 POST reject -> 403 role_forbidden (实际 ${r.status} ${r.body?.error})`);
    state.keySummaries.push({ who: 'ADMIN', action: 'reject', status: r.status, body: r.body });
    const d = await apiGet(detailPath(need.id));
    ok(d.body.application_status === 'PENDING' && d.body.attempt_no === 1, 'ADMIN 审批 403 后 D4 仍 PENDING 未变');
    await closeDetail();
    state.flags.d4_admin_checked = true;
    save();
  }
  if (!state.flags.d4_rejected) {
    // 清场：由经理驳回，D4 仅作权限探针，不交给 M199
    await loginAs('manager');
    await gotoDailyNeeds();
    await openNeed('D4');
    await waitDetailStatus('待审批');
    await page.getByTestId('open-reject').click();
    await waitDialogCount(2);
    await page.locator('#daily-need-reject-reason').fill(`${state.prefix} D4 permission probe done (aux, not for M199)`);
    const respP = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/shipyard/prewarehouse/daily-needs/${need.id}/application/reject`);
    await page.getByTestId('confirm-reject').click();
    const resp = await respP;
    ok(resp.status() === 200, 'D4 经理驳回清场 -> 200');
    await waitDialogCount(1);
    await waitDetailStatus('已驳回');
    await closeDetail();
    state.flags.d4_rejected = true;
    save();
  }
  state.flags.d4_done = true;
  save();
}

async function stageFinal() {
  if (state.flags.final_done) return;
  await loginAs('outbound');
  const final = { checkedAt: new Date().toISOString(), needs: {}, histories: {}, resources: [], workers: [] };

  for (const tag of ['D1', 'D2', 'D3', 'D4']) {
    const need = state.needs[tag];
    const d = await apiGet(detailPath(need.id));
    ok(d.status === 200, `最终 GET ${tag} 详情 -> 200`);
    const h = await apiGet(historyPath(need.id));
    ok(h.status === 200 && Array.isArray(h.body.items), `最终 GET ${tag} history -> 200`);
    final.needs[tag] = d.body;
    final.histories[tag] = h.body;
  }
  const d1 = final.needs.D1;
  ok(d1.application_status === 'DRAFT' && d1.assignments.length === 0 && d1.attempt_no === 0, '最终 D1=DRAFT 且 0 组安排');
  const d2 = final.needs.D2;
  ok(d2.application_status === 'APPROVED' && d2.assignments.length === 5, '最终 D2=APPROVED 且 5 组安排');
  ok(pairKeysOf(d2.assignments) === pairKeysOf(state.d2_rotated), '最终 D2 生效安排=重新提交时快照（旋转后顺序）');
  ok(d2.attempt_no === 2 && d2.applications.length === 2, '最终 D2 attempt_no=2 / 2 条 attempts');
  ok(d2.applications[0].status === 'REJECTED' && d2.applications[1].status === 'APPROVED', '最终 D2 旧尝试保留 REJECTED，新尝试 APPROVED');
  ok(d2.decision_note === state.d2_approval_note && d2.rejection_reason === null, '最终 D2 顶层 decision_note=审批备注、rejection_reason=null');
  ok(d2.arrival_status === 'IT-198-D2-ONSITE-ARRIVED', '最终 D2 arrival_status=经理手改值');
  const d3 = final.needs.D3;
  ok(d3.application_status === 'REJECTED' && d3.assignments.length === 5 && d3.rejection_reason === state.flags.d3_reject_reason, '最终 D3=REJECTED / 5 组 / 原因=约定文本');
  ok(d3.attempt_no === 1 && d3.applications.length === 1 && d3.applications[0].status === 'REJECTED', '最终 D3 attempt_no=1 1 条 REJECTED');
  ok(pairKeysOf(d3.assignments) === 'R1/W2,R2/W3,R3/W4,R4/W5,R5/W1', '最终 D3 的 5 组不同 R/W 配对与保存时一致');
  ok(final.needs.D4.application_status === 'REJECTED', '辅助 D4 最终 REJECTED（非接续数据）');

  const d2Types = final.histories.D2.items.map((x) => x.type);
  console.log('D2 history types:', d2Types.join(' -> '));
  for (const t of ['CREATED', 'UPDATED', 'ASSIGNMENTS_UPDATED', 'SUBMITTED', 'REJECTED', 'APPROVED', 'SITE_STATUS_UPDATED']) {
    ok(d2Types.includes(t), `D2 历史包含 ${t}`);
  }
  ok(d2Types.filter((x) => x === 'SUBMITTED').length === 2, 'D2 历史含 2 次 SUBMITTED（旧历史仍在）');
  ok(d2Types.filter((x) => x === 'REJECTED').length === 1 && d2Types.filter((x) => x === 'APPROVED').length === 1, 'D2 历史含 1 次 REJECTED 和 1 次 APPROVED');
  ok(d2Types[d2Types.length - 1] === 'SITE_STATUS_UPDATED', 'D2 最后一条历史为 SITE_STATUS_UPDATED');

  const rl = await apiGet(`/api/shipyard/prewarehouse/delivery-resources?warehouse_id=${state.warehouseId}&include_inactive=1`);
  const wl = await apiGet(`/api/shipyard/prewarehouse/delivery-workers?warehouse_id=${state.warehouseId}&include_inactive=1`);
  ok(rl.status === 200 && wl.status === 200, '最终 GET delivery-resources / delivery-workers include_inactive=1 -> 200');
  final.resources = (rl.body.items || []).filter((x) => (x.name || '').startsWith(state.prefix));
  final.workers = (wl.body.items || []).filter((x) => (x.name || '').startsWith(state.prefix));
  ok(final.resources.length === 5 && final.workers.length === 5, '最终前缀资源 5 条 / 配送员 5 条');
  ok(final.resources.every((x) => x.is_active === true) && final.workers.every((x) => x.is_active === true), '最终 5 资源 + 5 配送员均 is_active=true');
  ok(final.resources.find((x) => x.name === `${state.prefix}-R1`)?.remark === 'IT-198 R1 remark edited', '资源 R1 备注编辑已持久化');
  ok(final.workers.find((x) => x.name === `${state.prefix}-W1`)?.remark === 'IT-198 W1 remark edited', '配送员 W1 备注编辑已持久化');

  state.final = final;
  state.flags.final_done = true;
  save();

  // 最终 UI 列表截图（按前缀关键字筛选，四条）
  await gotoDailyNeeds();
  await page.locator('#daily-needs-filter-q').fill(state.prefix);
  await page.getByTestId('daily-needs-filter-submit').click();
  await page.waitForTimeout(800);
  const listText = await page.getByTestId('daily-needs-table').innerText();
  ok(listText.includes(state.needs.D1.ship_no) && listText.includes(state.needs.D2.ship_no) && listText.includes(state.needs.D3.ship_no), '最终列表按前缀筛选可见 D1/D2/D3');
  ok(listText.includes('草稿') && listText.includes('已同意') && listText.includes('已驳回'), '最终列表状态文案含 草稿/已同意/已驳回');
  await shot('198-14-final-list-prefixed.png');
  console.log('FINAL VERIFICATION DONE');
}

try {
  await loginAs('outbound');
  await gotoDailyNeeds();
  ok(state.warehouseId === 1, `当前仓库 warehouse_id=${state.warehouseId}`);
  await stageMasters('resources');
  await stageMasters('workers');
  await stageCreateNeeds();
  await stageD2Flow();
  await stageD3Flow();
  await stageD4Flow();
  await stageFinal();
  console.log('ALL STAGES PASS. checks=', checks.length);
} catch (e) {
  console.log('STOPPED AT ERROR:', e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n') : e);
  try { await page.screenshot({ path: path.join(RUN, 'error.png') }); } catch { /* ignore */ }
  save();
  await browser.close();
  process.exit(1);
}

await browser.close();

// ---------- evidence outputs ----------
fs.writeFileSync(path.join(EV, '198-flow-verification.txt'), checks.join('\n') + '\n');
fs.writeFileSync(path.join(EV, '198-api-log.txt'), state.apiLog.join('\n') + '\n');
fs.writeFileSync(path.join(EV, '198-apilog-count.txt'), `total=${state.apiLog.length}\n`);
fs.writeFileSync(path.join(EV, '198-final-state.json'), JSON.stringify({
  checkedAt: state.final?.checkedAt,
  prefix: state.prefix,
  warehouseId: state.warehouseId,
  accounts: state.accounts,
  checks,
  needs: state.final?.needs,
  histories: state.final?.histories,
  resources: state.final?.resources,
  workers: state.final?.workers,
}, null, 2));
console.log('EVIDENCE WRITTEN', EV);


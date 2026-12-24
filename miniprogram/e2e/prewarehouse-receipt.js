'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ApiClient, sleep } = require('./lib/api');
const { Harness } = require('./lib/harness');
const {
  createPrewarehouseFixture,
  listAllPrewarehouseGroups,
} = require('./lib/prewarehouse-fixture');

const EVIDENCE_DIR = path.resolve(__dirname, '../../docs/evidence/142');
const REPO_ROOT = path.resolve(__dirname, '../..');
const API_BASE = process.env.F90_API_BASE || 'http://127.0.0.1:5000/api';
const MANAGER = 'demo_shipyard_manager';
const RECEIVER = 'demo_shipyard_receiver';
const PASSWORD = process.env.F90_PASSWORD;
if (!PASSWORD) throw new Error('缺少环境变量 F90_PASSWORD');

async function runCase(h, evidence, caseId, title, fn) {
  const started = Date.now();
  h.log('case', { case: caseId, title, status: 'start' });
  try {
    await fn();
    const durationMs = Date.now() - started;
    h.log('case', { case: caseId, title, status: 'PASS', durationMs });
    evidence.cases.push({ case: caseId, title, status: 'PASS', durationMs });
  } catch (error) {
    const durationMs = Date.now() - started;
    h.log('error', { case: caseId, title, message: error.message, stack: error.stack });
    evidence.cases.push({ case: caseId, title, status: 'FAIL', message: error.message, durationMs });
    throw error;
  }
}

async function elementTexts(root, selector) {
  const elements = await root.$$(selector);
  const texts = [];
  for (const element of elements) {
    texts.push(String(await element.text()).trim());
  }
  return texts;
}

function assertNoRetiredQuantityText(h, text, label) {
  for (const term of ['清单', '差异', '库存', '累计出库']) {
    h.equal(text.includes(term), false, `${label}不应再出现“${term}”`);
  }
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const evidence = {
    batch: 'M142',
    startedAt: new Date().toISOString(),
    apiBase: API_BASE,
    fixture: null,
    screenshot: '',
    cases: [],
    consoleErrors: [],
    exceptions: [],
  };
  const h = await new Harness({
    evidenceDir: EVIDENCE_DIR,
    logFile: path.join(EVIDENCE_DIR, '142-run.jsonl'),
  }).connect();
  const api = new ApiClient({ baseUrl: API_BASE });
  let fixture = null;

  try {
    await api.login(MANAGER, PASSWORD);

    await runCase(
      h,
      evidence,
      'M142-E01',
      '公开 API 导入合成未实收托盘组并核对初始状态',
      async () => {
        fixture = await createPrewarehouseFixture(api, { warehouseId: 1 });
        evidence.fixture = {
          importId: fixture.importId,
          groupId: fixture.groupId,
          shipNo: fixture.shipNo,
          palletNo: fixture.palletNo,
          fileName: fixture.fileName,
          actualStorageLocation: fixture.actualStorageLocation,
          sourceStorageLocation: fixture.sourceStorageLocation,
          expectedItems: fixture.expectedItems,
        };
        h.log('fixture', evidence.fixture);
        h.equal(fixture.imported.pallet_group_count, 1, '导入应创建一个托盘组');
        h.equal(fixture.imported.item_count, 2, '导入应创建两条物资');
        const before = await api.getPrewarehousePalletGroup(fixture.groupId);
        h.equal(before.receipt, null, '新托盘组应未实收');
        h.equal(before.pallet_group.actual_quantity_total, null, '新托盘组实收合计应为空');
        h.equal(before.pallet_group.storage_location, fixture.sourceStorageLocation, '来源库位已保存');
        h.equal(before.items.length, 2, '详情应返回两条物资');
      },
    );

    await runCase(
      h,
      evidence,
      'M142-E02',
      '首页入口、待实收列表与本地船号托盘号筛选',
      async () => {
        await h.login(RECEIVER, PASSWORD);
        let page = await h.waitForPage('pages/home/index');
        const home = await h.waitForData(
          (data) => data.canPrewarehouseReceipt === true
            && data.session?.user?.role === 'RECEIVER',
          '收货员首页前置仓实收入口',
          15000,
        );
        h.equal(home.canPrewarehouseReceipt, true, '收货员应看到前置仓实收入口');
        h.equal((await page.$$('.prewarehouse-card')).length, 1, '首页应展示一个前置仓现场实收卡');
        await h.openHomeCard('prewarehouse-receipt');
        await h.waitForPage('pages/prewarehouse-receipt/index');
        const list = await h.waitForData(
          (data) => data.canUse
            && !data.loading
            && Array.isArray(data.pendingGroups),
          '待实收托盘列表加载',
          30000,
        );
        h.equal(list.warehouseId, '1', '页面沿用当前会话仓库');
        h.equal(list.error, '', '待实收列表不应报错');
        h.assert(
          list.pendingGroups.some((item) => item.group_id === fixture.groupId),
          '待实收列表应包含合成夹具托盘组',
        );

        page = await h.currentPage();
        const searchInput = await page.$('.search-input');
        h.assert(searchInput, '待实收列表应有船号/托盘号筛选输入');
        await searchInput.input(fixture.palletNo);
        const filtered = await h.waitForData(
          (data) => data.keyword === fixture.palletNo
            && data.visibleGroups.length === 1
            && data.visibleGroups[0].group_id === fixture.groupId,
          '本地筛选命中夹具托盘号',
          10000,
        );
        h.equal(filtered.visibleGroups[0].listed_quantity_total_text, '10', '列表展示应收数量合计');
        const listCard = await page.$('.group-card');
        h.assert(listCard, '筛选后应出现夹具托盘组卡片');
        h.equal(
          (await elementTexts(listCard, '.label')).join('|'),
          '物资条数|应收数量合计',
          '待实收列表只展示物资条数与应收数量合计',
        );
        assertNoRetiredQuantityText(h, String(await listCard.text()), '待实收列表');
      },
    );

    await runCase(
      h,
      evidence,
      'M142-E03',
      '打开待收组、默认空白逐行填数、手填实际库位并提交整组实收',
      async () => {
        let page = await h.currentPage();
        const card = await page.$('.group-card');
        h.assert(card, '筛选后应出现夹具托盘组卡片');
        await h.tapElement(card);
        const detail = await h.waitForData(
          (data) => data.selectedGroupId === fixture.groupId
            && !data.detailLoading
            && Boolean(data.detail)
            && data.canSubmit,
          '托盘组明细加载',
          20000,
        );
        h.equal(detail.items.length, 2, '明细应展示全部两条物资');
        h.assert(
          detail.items.every((item) => item.actual_quantity === ''),
          '每条实收数量输入必须默认空白',
        );
        h.equal(detail.actualStorageLocation, '', '实际库位默认不得预填来源库位');
        h.equal(
          detail.detail.pallet_group.storage_location,
          fixture.sourceStorageLocation,
          '来源库位只作为到货记录字段保留',
        );
        h.equal(detail.items[0].listed_quantity_text, '4', '第一条应收数量展示');
        h.equal(detail.items[1].listed_quantity_text, '6', '第二条应收数量展示');

        page = await h.currentPage();
        const detailHead = await page.$('.detail-head');
        h.assert(detailHead, '托盘组明细头应存在');
        const detailHeadText = String(await detailHead.text());
        h.assert(detailHeadText.includes('应收数量合计 10'), '明细头展示应收数量合计');
        assertNoRetiredQuantityText(h, detailHeadText, '明细头');
        const itemCards = await page.$$('.item-card');
        h.equal(itemCards.length, 2, '页面应展示两张物资明细卡');
        const itemTexts = [];
        for (const itemCard of itemCards) {
          itemTexts.push(String(await itemCard.text()));
        }
        h.assert(itemTexts[0].includes('应收数量：4'), '第一条物资展示应收数量');
        h.assert(itemTexts[1].includes('应收数量：6'), '第二条物资展示应收数量');
        for (const itemText of itemTexts) {
          assertNoRetiredQuantityText(h, itemText, '物资明细');
        }
        const quantityInputs = await page.$$('.quantity-input');
        h.equal(quantityInputs.length, 2, '页面应有两个逐行实收数量输入');
        await quantityInputs[0].input('3.5');
        await sleep(250);
        await quantityInputs[1].input('0');
        await sleep(250);
        const locationInput = await page.$('.location-input');
        h.assert(locationInput, '页面应有实际库位输入');
        await locationInput.input(`  ${fixture.actualStorageLocation}  `);
        await sleep(250);
        const noteInput = await page.$('.note-input');
        h.assert(noteInput, '页面应有可选备注输入');
        await noteInput.input(fixture.note);
        await h.waitForData(
          (data) => data.items[0]?.actual_quantity === '3.5'
            && data.items[1]?.actual_quantity === '0'
            && String(data.actualStorageLocation || '').trim() === fixture.actualStorageLocation
            && data.note === fixture.note,
          '手工录入内容进入页面状态',
          10000,
        );

        const submit = await h.findText('button', '提交整组实收');
        await h.tapElement(submit);
        const success = await h.waitForData(
          (data) => data.success
            && data.success.group_id === fixture.groupId
            && !data.submitting
            && data.pendingGroups.every((item) => item.group_id !== fixture.groupId),
          '整组实收提交成功并刷新待收列表',
          30000,
        );
        h.equal(success.error, '', '提交成功页不应出现列表错误');
        h.equal(success.success.ship_no, fixture.shipNo, '成功结果展示船号');
        h.equal(success.success.pallet_no, fixture.palletNo, '成功结果展示托盘号');
        h.equal(
          success.success.actual_storage_location,
          fixture.actualStorageLocation,
          '成功结果展示服务端实际库位',
        );
        h.equal(success.success.actual_quantity_total_text, '3.5', '成功结果展示实收合计');
        h.equal(success.success.listed_quantity_total_text, '10', '成功结果展示应收合计');
        h.equal(Object.hasOwn(success.success, 'inventory_quantity_total_text'), false, '成功结果不再携带库存合计');
        h.equal(Object.hasOwn(success.success, 'difference_quantity_total_text'), false, '成功结果不再携带差异合计');
        h.equal(
          success.visibleGroups.some((item) => item.group_id === fixture.groupId),
          false,
          '待实收列表不应再出现已提交托盘组',
        );

        page = await h.currentPage();
        const successCard = await page.$('.receipt-success');
        h.assert(successCard, '提交成功后应展示成功结果卡');
        h.equal(
          (await elementTexts(successCard, '.label')).join('|'),
          '应收合计|实收合计',
          '成功页只显示应收合计与实收合计',
        );
        h.equal(
          (await elementTexts(successCard, '.value')).join('|'),
          '10|3.5',
          '成功页应收合计与实收合计数值正确',
        );
        assertNoRetiredQuantityText(h, String(await successCard.text()), '成功页');

        await h.scrollTo(0);
        await sleep(500);
        const screenshotPath = await h.screenshot(
          'm142-prewarehouse-receipt-success',
          { maxWidth: 390, maxHeight: 844 },
        );
        evidence.screenshot = path.relative(REPO_ROOT, screenshotPath).replaceAll('\\', '/');
      },
    );

    await runCase(
      h,
      evidence,
      'M142-E04',
      '通过公开 API 回读实际库位、actual、inventory 与 difference',
      async () => {
        const after = await api.getPrewarehousePalletGroup(fixture.groupId);
        h.equal(after.receipt.actual_storage_location, fixture.actualStorageLocation, '实收头实际库位回读');
        h.equal(after.pallet_group.actual_storage_location, fixture.actualStorageLocation, '托盘组实际库位回读');
        h.equal(after.receipt.note, fixture.note, '备注回读');
        h.equal(Number(after.pallet_group.listed_quantity_total), 10, '整组应收合计回读');
        h.equal(Number(after.pallet_group.actual_quantity_total), 3.5, '整组实收合计回读');
        h.equal(Number(after.pallet_group.inventory_quantity_total), 3.5, '整组库存派生值仅 API 回读');
        h.equal(Number(after.pallet_group.difference_quantity_total), 6.5, '整组差异派生值仅 API 回读');
        h.equal(after.items.length, 2, '回读明细条数');
        fixture.expectedItems.forEach((expected, index) => {
          const actual = after.items[index];
          h.equal(actual.item_name, expected.item_name, `第 ${index + 1} 行物资名称`);
          h.equal(Number(actual.listed_quantity), Number(expected.listed_quantity), `第 ${index + 1} 行应收数量`);
          h.equal(Number(actual.actual_quantity), Number(expected.actual_quantity), `第 ${index + 1} 行实际数量`);
          h.equal(Number(actual.inventory_quantity), Number(expected.inventory_quantity), `第 ${index + 1} 行库存派生值仅 API 回读`);
          h.equal(Number(actual.difference_quantity), Number(expected.difference_quantity), `第 ${index + 1} 行差异派生值仅 API 回读`);
        });
        const listed = (await listAllPrewarehouseGroups(api, 1))
          .find((item) => item.group_id === fixture.groupId);
        h.assert(listed, 'API 列表仍能查到已实收托盘组');
        h.equal(Number(listed.actual_quantity_total), 3.5, '列表实际合计已回写');
        h.assert(listed.actual_quantity_total !== null, '已实收组不应再被识别为待实收');
      },
    );

    await h.assertNoUncaught();
    evidence.finishedAt = new Date().toISOString();
    evidence.status = 'PASS';
    evidence.consoleErrors = h.consoleErrors;
    evidence.exceptions = h.exceptions;
    h.log('summary', { status: 'PASS', cases: evidence.cases.length });
  } catch (error) {
    evidence.finishedAt = new Date().toISOString();
    evidence.status = 'FAIL';
    evidence.error = error.message;
    evidence.consoleErrors = h.consoleErrors;
    evidence.exceptions = h.exceptions;
    h.log('summary', { status: 'FAIL', error: error.message });
    throw error;
  } finally {
    await h.disconnect();
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, '142-run.json'),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

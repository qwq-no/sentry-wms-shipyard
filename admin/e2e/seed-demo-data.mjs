import process from 'node:process';
import { createApi } from './api.js';
import {
  INBOUND_HEADERS,
  apiOk,
  buildInboundXlsx,
  confirmManifestByApi,
  getManifestDetailByNo,
  previewManifestByApi,
} from './inbound-helpers.js';
import {
  assignStage2Scan,
  uploadStage2Scan,
} from './inbound-stage2-helpers.js';
import {
  createNoTicketException,
  getExceptionByApi,
} from './inbound-exception-helpers.js';

// F121: durable demo/test seed for a clean development database. Every write
// goes through the public HTTP API; this script never runs SQL and must never
// invoke tools/e2e_ui/run.ps1 (whose backup/restore would preserve the seed).
const SEED_PREFIX = 'DEMO-';
const WAREHOUSE_ID = 1;
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:8090';
const SEED_DATE = new Date().toISOString().slice(0, 10);

const STOCK_PLAN = [
  { shipNo: 'H9909', engineeringNo: 'H9909', productionDrawingNo: 'D-001', ticketCount: 4 },
  { shipNo: 'H9910', engineeringNo: 'H9910', productionDrawingNo: 'D-001', ticketCount: 3 },
  { shipNo: 'H9911', engineeringNo: 'H9911', productionDrawingNo: 'D-001', ticketCount: 3 },
  {
    shipNo: 'H3965517',
    engineeringNo: 'H3965517',
    productionDrawingNo: 'D-001',
    ticketCount: 3,
  },
];

function fail(message) {
  throw new Error(message);
}

function assertLocalBaseUrl() {
  let parsed;
  try {
    parsed = new URL(BASE_URL);
  } catch {
    fail(`E2E_BASE_URL 不是合法 URL：${BASE_URL}`);
  }
  if (parsed.protocol !== 'http:') {
    fail(`BASE_URL 只能使用本机 http 开发地址，当前为 ${BASE_URL}`);
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
    fail(`BASE_URL 只能是本机开发地址，当前主机为 ${parsed.hostname}`);
  }
  return parsed;
}

async function assertNoSeed(api) {
  const manifestsBody = await apiOk(
    api.rawGet(`/shipyard/inbound/manifests?warehouse_id=${WAREHOUSE_ID}&limit=200`),
    '读取入库清单以检查种子标记',
  );
  const seededManifests = (manifestsBody.manifests || []).filter(
    (row) => String(row.manifest_no || '').startsWith(SEED_PREFIX),
  );
  if (seededManifests.length > 0) {
    fail(
      `发现已有 ${SEED_PREFIX} 种子清单（${seededManifests[0].manifest_no}），拒绝重复造数；`
        + '请先执行 B120 重置脚本清空 sentry，再重新运行本脚本。',
    );
  }
  const ticketsBody = await api.listTickets({ limit: '200' });
  const seededTickets = (ticketsBody.items || []).filter(
    (row) => String(row.material_code || '').startsWith(SEED_PREFIX),
  );
  if (seededTickets.length > 0) {
    fail(
      `发现已有 ${SEED_PREFIX} 种子票货（${seededTickets[0].ticket_no}），拒绝重复造数；`
        + '请先执行 B120 重置脚本清空 sentry，再重新运行本脚本。',
    );
  }
}

async function assertShipsReady(api) {
  const mappingsBody = await apiOk(
    api.rawGet(
      `/shipyard/zone-mappings?warehouse_id=${WAREHOUSE_ID}&active_only=false`,
    ),
    '读取区域船号映射',
  );
  const bindingsBody = await apiOk(
    api.rawGet('/shipyard/bindings?active_only=false'),
    '读取船号绑定',
  );
  const mappings = mappingsBody.mappings || [];
  const bindings = bindingsBody.bindings || [];
  const problems = [];
  for (const plan of STOCK_PLAN) {
    const mapping = mappings.find(
      (row) => row.ship_no === plan.shipNo
        && row.status === 'ACTIVE'
        && row.is_primary,
    );
    if (!mapping) {
      problems.push(`${plan.shipNo} 没有 ACTIVE 区域主映射`);
    }
    const binding = bindings.find(
      (row) => row.ship_no === plan.shipNo
        && row.status === 'ACTIVE'
        && (!row.engineering_no || row.engineering_no === plan.engineeringNo)
        && (!row.production_drawing_no
          || row.production_drawing_no === plan.productionDrawingNo),
    );
    if (!binding) {
      problems.push(`${plan.shipNo} 没有匹配的 ACTIVE 船号绑定`);
    }
  }
  if (problems.length > 0) {
    fail(
      `种子前置检查失败（不修改基础配置）：${problems.join('；')}。`
        + '请先在船厂设置中配置基础绑定/区域映射，或改用已配置的船号。',
    );
  }
}

async function pickStorageBin(api) {
  const body = await apiOk(
    api.rawGet(`/shipyard/inventory/bins?warehouse_id=${WAREHOUSE_ID}`),
    '读取库位',
  );
  const active = (body.bins || []).filter(
    (bin) => bin.is_active !== false && bin.zone_type !== 'QUARANTINE',
  );
  const bin = active.find((row) => row.zone_type === 'PICKING')
    || active.find((row) => row.zone_type !== 'RECEIVING')
    || active[0];
  if (!bin) fail(`仓库 ${WAREHOUSE_ID} 没有可用库位，无法生成种子`);
  return bin;
}

function seedRows(plan, startSeq, manifestNo) {
  const rows = [];
  for (let index = 0; index < plan.ticketCount; index += 1) {
    const seq = startSeq + index;
    const suffix = String(seq).padStart(2, '0');
    rows.push([
      index + 1,
      plan.shipNo,
      plan.engineeringNo,
      `${SEED_PREFIX}MAT-${suffix}`,
      `演示入库件 ${suffix}`,
      plan.productionDrawingNo,
      `演示图 ${suffix}`,
      10 + (seq % 3) * 2,
      `${manifestNo}-DN`,
      `${manifestNo}-PO`,
      '件',
      `${SEED_PREFIX}SPEC-${suffix}`,
    ]);
  }
  return rows;
}

function ticketMap(detail) {
  const lines = new Map(
    (detail.lines || []).map((line) => [line.material_code, line]),
  );
  const tickets = new Map(
    (detail.tickets || []).map((ticket) => [ticket.inbound_line_id, ticket]),
  );
  return { lines, tickets };
}

async function createSeedStockBatch(api, plan, manifestNo, deliveryNoteNo, startSeq, bin) {
  const rows = seedRows(plan, startSeq, manifestNo);
  const preview = await previewManifestByApi(api, {
    buffer: buildInboundXlsx([INBOUND_HEADERS, ...rows]),
    fileName: `${manifestNo}.xlsx`,
    manifestNo,
  });
  const manifestId = preview.manifest.manifest_id;
  await confirmManifestByApi(api, manifestId);
  const detail = await getManifestDetailByNo(api, manifestNo);
  const { lines, tickets } = ticketMap(detail);
  const batchPayload = await apiOk(
    api.rawPost('/shipyard/inbound/receipt-batches', {
      warehouse_id: WAREHOUSE_ID,
      manifest_id: manifestId,
      delivery_note_no: deliveryNoteNo,
      arrival_date: SEED_DATE,
    }),
    `创建种子入库批次 ${manifestNo}`,
  );
  const batchId = batchPayload.batch.batch_id;
  const seededTickets = [];
  for (const row of rows) {
    const materialCode = row[3];
    const line = lines.get(materialCode);
    const ticket = line ? tickets.get(line.line_id) : null;
    if (!line || !ticket) {
      fail(`种子清单 ${manifestNo} 的明细 ${materialCode} 没有生成票货`);
    }
    const quantity = Number(line.declared_quantity);
    const suffix = `${row[0]}-1`;
    const scan = await uploadStage2Scan(api, {
      batchId,
      binId: bin.bin_id,
      suffix,
      quantity,
      qualityStatus: 'QUALIFIED',
      marker: `${manifestNo}-${row[0]}`,
    });
    await assignStage2Scan(api, {
      batchId,
      scanId: scan.scan_id,
      ticketId: ticket.ticket_id,
      allocationType: 'NORMAL',
      quantity,
      binId: bin.bin_id,
      qualityStatus: 'QUALIFIED',
    });
    seededTickets.push({
      ticketId: ticket.ticket_id,
      ticketNo: ticket.ticket_no,
      materialCode,
      shipNo: plan.shipNo,
      productionDrawingNo: plan.productionDrawingNo,
      quantity,
      suffix,
      scanId: scan.scan_id,
    });
  }
  const result = await apiOk(
    api.rawJson('POST', `/shipyard/inbound/receipt-batches/${batchId}/finalize`, {}),
    `最终入账种子批次 ${manifestNo}`,
  );
  return {
    manifestNo,
    manifestId,
    batchId,
    deliveryNoteNo,
    bin,
    tickets: seededTickets,
    finalizeTicketIds: (result.tickets || []).map((row) => row.ticket_id),
  };
}

async function createPendingBatch(api, manifestNo, deliveryNoteNo, bin) {
  const rows = seedRows(
    { shipNo: 'H9909', engineeringNo: 'H9909', productionDrawingNo: 'D-001', ticketCount: 1 },
    90,
    manifestNo,
  );
  const preview = await previewManifestByApi(api, {
    buffer: buildInboundXlsx([INBOUND_HEADERS, ...rows]),
    fileName: `${manifestNo}.xlsx`,
    manifestNo,
  });
  const manifestId = preview.manifest.manifest_id;
  await confirmManifestByApi(api, manifestId);
  const detail = await getManifestDetailByNo(api, manifestNo);
  const { lines, tickets } = ticketMap(detail);
  const line = lines.get(rows[0][3]);
  const ticket = line ? tickets.get(line.line_id) : null;
  if (!line || !ticket) fail(`待处理批次 ${manifestNo} 没有生成票货`);
  const batchPayload = await apiOk(
    api.rawPost('/shipyard/inbound/receipt-batches', {
      warehouse_id: WAREHOUSE_ID,
      manifest_id: manifestId,
      delivery_note_no: deliveryNoteNo,
      arrival_date: SEED_DATE,
    }),
    `创建待处理入库批次 ${manifestNo}`,
  );
  const batchId = batchPayload.batch.batch_id;
  const scan = await uploadStage2Scan(api, {
    batchId,
    binId: bin.bin_id,
    suffix: '1-1',
    quantity: Number(line.declared_quantity),
    qualityStatus: 'QUALIFIED',
    marker: `${manifestNo}-1`,
  });
  await assignStage2Scan(api, {
    batchId,
    scanId: scan.scan_id,
    ticketId: ticket.ticket_id,
    allocationType: 'NORMAL',
    quantity: Number(line.declared_quantity),
    binId: bin.bin_id,
    qualityStatus: 'QUALIFIED',
  });
  return {
    manifestNo,
    manifestId,
    batchId,
    deliveryNoteNo,
    ticketId: ticket.ticket_id,
    ticketNo: ticket.ticket_no,
    scanId: scan.scan_id,
  };
}

async function readBackTickets(api, seededTickets) {
  const rows = [];
  for (const ticket of seededTickets) {
    const detail = await api.getTicket(ticket.ticketId);
    rows.push({
      ticketId: ticket.ticketId,
      ticketNo: detail.ticket_no || ticket.ticketNo,
      materialCode: detail.material_code || ticket.materialCode,
      shipNo: detail.ship_no || ticket.shipNo,
      status: detail.status,
      onHandQuantity: Number(detail.on_hand_quantity),
      palletCount: (detail.pallets || []).length,
      productionDrawingNo: detail.production_drawing_no || '',
    });
  }
  return rows;
}

async function main() {
  const args = process.argv.slice(2);
  if (!args.includes('--confirm')) {
    console.error(
      '用法: node admin/e2e/seed-demo-data.mjs --confirm\n'
        + '环境变量 E2E_BASE_URL 可选，仅允许本机 http 开发地址。',
    );
    process.exitCode = 1;
    return;
  }
  const baseUrl = assertLocalBaseUrl();
  const api = await createApi('manager');
  try {
    await assertNoSeed(api);
    await assertShipsReady(api);
    const bin = await pickStorageBin(api);
    console.log(`SEED_TARGET=${baseUrl.origin}`);
    console.log(`SEED_BIN=${bin.bin_id} ${bin.bin_code} (${bin.zone_type || 'unknown'})`);

    const stockBatches = [];
    let startSeq = 1;
    for (let index = 0; index < STOCK_PLAN.length; index += 1) {
      const manifestNo = `${SEED_PREFIX}IN-${String(index + 1).padStart(2, '0')}`;
      const deliveryNoteNo = `${SEED_PREFIX}DN-${String(index + 1).padStart(2, '0')}`;
      const batch = await createSeedStockBatch(
        api,
        STOCK_PLAN[index],
        manifestNo,
        deliveryNoteNo,
        startSeq,
        bin,
      );
      stockBatches.push(batch);
      startSeq += STOCK_PLAN[index].ticketCount;
      console.log(
        `SEEDED_BATCH manifest=${manifestNo} batch=${batch.batchId} tickets=${batch.tickets.length}`,
      );
    }

    const allSeededTickets = stockBatches.flatMap((batch) => batch.tickets);
    if (allSeededTickets.length < 13) {
      fail(`种子票货只有 ${allSeededTickets.length} 张，至少需要 13 张以留出 1 张装车`);
    }
    const loadedTicket = allSeededTickets[allSeededTickets.length - 1];
    const loadedOrder = await api.createLoadedOrder(loadedTicket.ticketId);
    const loadedDetail = await api.getOrder(loadedOrder.orderId);
    if (loadedDetail.order?.status !== 'LOADED') {
      fail(`种子出库单未变成 LOADED：${loadedDetail.order?.status}`);
    }
    console.log(
      `SEEDED_LOADED order=${loadedOrder.orderId} orderNo=${loadedOrder.orderNo}`
        + ` ticket=${loadedOrder.ticketNo}`,
    );

    const pendingBatch = await createPendingBatch(
      api,
      `${SEED_PREFIX}IN-PENDING-01`,
      `${SEED_PREFIX}DN-PENDING-01`,
      bin,
    );
    console.log(
      `SEEDED_PENDING batch=${pendingBatch.batchId} manifest=${pendingBatch.manifestNo}`
        + ` scan=${pendingBatch.scanId}`,
    );

    const exceptionFixture = await createNoTicketException(api, {
      tag: `${SEED_PREFIX}OPEN-NT-01`,
    });
    const exceptionDetail = await getExceptionByApi(
      api,
      exceptionFixture.exception.exception_id,
    );
    console.log(
      `SEEDED_EXCEPTION exception=${exceptionFixture.exception.exception_id}`
        + ` type=${exceptionFixture.exception.exception_type}`,
    );

    const readBack = await readBackTickets(api, allSeededTickets);
    const loadedTicketAfter = readBack.find(
      (row) => row.ticketId === loadedTicket.ticketId,
    );
    const inStockReadBack = readBack.filter((row) => row.status === 'IN_STOCK');
    const inStockByShip = new Map();
    for (const row of inStockReadBack) {
      inStockByShip.set(row.shipNo, (inStockByShip.get(row.shipNo) || 0) + 1);
    }
    const problems = [];
    if (inStockReadBack.length < 12) {
      problems.push(`IN_STOCK 票货只有 ${inStockReadBack.length} 张`);
    }
    if (loadedTicketAfter?.status === 'IN_STOCK') {
      problems.push(`装车票 ${loadedTicketAfter.ticketNo} 仍为 IN_STOCK`);
    }
    if (inStockByShip.size < 3) {
      problems.push(`IN_STOCK 票货只覆盖 ${inStockByShip.size} 艘船`);
    }
    if (![...inStockByShip.values()].some((count) => count >= 2)) {
      problems.push('没有同船至少 2 张 IN_STOCK 票货');
    }
    if (inStockReadBack.some((row) => !(row.onHandQuantity > 0))) {
      problems.push('存在 on_hand_quantity 不大于 0 的 IN_STOCK 票货');
    }
    if (inStockReadBack.some((row) => row.palletCount < 1)) {
      problems.push('存在没有托盘的 IN_STOCK 票货');
    }
    if (inStockReadBack.some((row) => !row.productionDrawingNo)) {
      problems.push('存在 production_drawing_no 为空的 IN_STOCK 票货');
    }
    if (exceptionDetail.status !== 'OPEN') {
      problems.push(`异常状态不是 OPEN：${exceptionDetail.status}`);
    }
    const pendingTicket = await api.getTicket(pendingBatch.ticketId);
    if (pendingTicket.status === 'IN_STOCK') {
      problems.push(`待处理批次票 ${pendingTicket.ticket_no} 已变成 IN_STOCK`);
    }
    if (problems.length > 0) {
      fail(`种子验证失败：${problems.join('；')}`);
    }

    const inventory = await api.listTickets({ limit: '200' });
    const ordersBody = await apiOk(
      api.rawGet(`/shipyard/outbound/orders?warehouse_id=${WAREHOUSE_ID}`),
      '读取最终出库单列表',
    );
    const allTickets = inventory.items || [];
    const allOrders = ordersBody.orders || [];
    const summary = {
      baseUrl: baseUrl.origin,
      seedPrefix: SEED_PREFIX,
      seedDate: SEED_DATE,
      bin: bin.bin_id,
      stockBatches: stockBatches.map((batch) => ({
        manifestNo: batch.manifestNo,
        manifestId: batch.manifestId,
        batchId: batch.batchId,
        deliveryNoteNo: batch.deliveryNoteNo,
        tickets: batch.tickets.map((ticket) => ({
          ticketId: ticket.ticketId,
          ticketNo: ticket.ticketNo,
          materialCode: ticket.materialCode,
          shipNo: ticket.shipNo,
          quantity: ticket.quantity,
          suffix: ticket.suffix,
          scanId: ticket.scanId,
        })),
      })),
      loadedOrder: {
        orderId: loadedOrder.orderId,
        orderNo: loadedOrder.orderNo,
        taskId: loadedOrder.taskId,
        ticketId: loadedOrder.ticketId,
        ticketNo: loadedOrder.ticketNo,
        orderStatus: loadedDetail.order.status,
        ticketStatus: loadedTicketAfter?.status,
      },
      pendingBatch: {
        ...pendingBatch,
        ticketStatus: pendingTicket.status,
      },
      openException: {
        exceptionId: exceptionFixture.exception.exception_id,
        exceptionType: exceptionFixture.exception.exception_type,
        status: exceptionDetail.status,
      },
      verification: {
        seededTickets: readBack.length,
        seededInStockTickets: inStockReadBack.length,
        seededInStockByShip: Object.fromEntries(inStockByShip),
        allTickets: allTickets.length,
        allInStockTickets: allTickets.filter((row) => row.status === 'IN_STOCK').length,
        allLoadedOrders: allOrders.filter((row) => row.status === 'LOADED').length,
        inStock: inStockReadBack,
      },
    };
    console.log('=== SEED_SUMMARY_JSON_BEGIN ===');
    console.log(JSON.stringify(summary, null, 2));
    console.log('=== SEED_SUMMARY_JSON_END ===');
  } finally {
    await api.dispose();
  }
}

main().catch((error) => {
  console.error(`SEED_FAILED: ${error.message}`);
  process.exitCode = 1;
});

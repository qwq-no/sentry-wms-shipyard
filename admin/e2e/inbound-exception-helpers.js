import { apiOk } from './inbound-helpers.js';
import {
  STAGE2_ROWS,
  assignStage2Scan,
  createStage2Fixture,
  uploadStage2Scan,
} from './inbound-stage2-helpers.js';

// F111: fixtures use the public B101/B103 APIs. Each fixture finalizes its own
// batch so the B110 exception-list endpoints have Open records to drive the
// page. run.ps1 restores the dev database after the suite.
export async function createOverException(api, { tag }) {
  const row = [...STAGE2_ROWS[0]];
  row[7] = 4;
  const fixture = await createStage2Fixture(api, { tag, rows: [row] });
  const ticket = fixture.ticketForLine('MAT-F104-LONG-001', 4);
  const scan = await uploadStage2Scan(api, {
    batchId: fixture.batchId,
    binId: fixture.binId,
    suffix: '1-1',
    quantity: 6,
    qualityStatus: 'QUALIFIED',
    marker: `${tag}-over`,
  });
  await assignStage2Scan(api, {
    batchId: fixture.batchId,
    scanId: scan.scan_id,
    ticketId: ticket.ticket_id,
    allocationType: 'OVER',
    quantity: 6,
    binId: fixture.binId,
  });
  const result = await apiOk(
    api.rawJson('POST', `/shipyard/inbound/receipt-batches/${fixture.batchId}/finalize`, {}),
    `最终入账 F111 超收夹具 ${tag}`,
  );
  const exception = (result.exceptions || []).find(
    (item) => item.exception_type === 'OVER',
  );
  if (!exception) {
    throw new Error(`F111 超收夹具 ${tag} 未生成 OVER 异常：${JSON.stringify(result.exceptions || [])}`);
  }
  return { fixture, ticket, scan, exception, result };
}

export async function createNoTicketException(api, { tag }) {
  const batchPayload = await apiOk(
    api.rawJson('POST', '/shipyard/inbound/receipt-batches', {
      warehouse_id: 1,
      source: 'NO_TICKET',
      delivery_note_no: `DN-F111-NT-${tag}`,
      arrival_date: '2026-12-18',
    }),
    `创建 F111 无票批次 ${tag}`,
  );
  const batchId = batchPayload.batch.batch_id;
  const binsPayload = await apiOk(
    api.rawGet('/shipyard/inbound/receiving-bins?warehouse_id=1'),
    '读取 F111 无票夹具库位',
  );
  const bin = (binsPayload.bins || [])[0];
  if (!bin) throw new Error('仓库 1 没有可用库位，无法创建 F111 无票夹具');
  const scan = await uploadStage2Scan(api, {
    batchId,
    binId: bin.bin_id,
    suffix: '9-1',
    quantity: 2,
    qualityStatus: 'QUALIFIED',
    marker: `f111-nt-${tag}`,
  });
  await assignStage2Scan(api, {
    batchId,
    scanId: scan.scan_id,
    ticketId: null,
    allocationType: 'NO_TICKET',
    quantity: 2,
    binId: bin.bin_id,
  });
  const result = await apiOk(
    api.rawJson('POST', `/shipyard/inbound/receipt-batches/${batchId}/finalize`, {}),
    `最终入账 F111 无票夹具 ${tag}`,
  );
  const exception = (result.exceptions || []).find(
    (item) => item.exception_type === 'NO_TICKET',
  );
  if (!exception) {
    throw new Error(`F111 无票夹具 ${tag} 未生成 NO_TICKET 异常：${JSON.stringify(result.exceptions || [])}`);
  }
  return { batchId, scan, exception, result, bin };
}

export async function createAcceptableOverException(api, { tag }) {
  const row = [...STAGE2_ROWS[0]];
  row[7] = 4;
  const fixture = await createStage2Fixture(api, { tag, rows: [row] });
  const ticket = fixture.ticketForLine('MAT-F104-LONG-001', 4);
  const normalScan = await uploadStage2Scan(api, {
    batchId: fixture.batchId,
    binId: fixture.binId,
    suffix: '2-1',
    quantity: 4,
    qualityStatus: 'QUALIFIED',
    marker: `${tag}-normal`,
  });
  await assignStage2Scan(api, {
    batchId: fixture.batchId,
    scanId: normalScan.scan_id,
    ticketId: ticket.ticket_id,
    allocationType: 'NORMAL',
    quantity: 4,
    binId: fixture.binId,
  });
  const overScan = await uploadStage2Scan(api, {
    batchId: fixture.batchId,
    binId: fixture.binId,
    suffix: '1-1',
    quantity: 6,
    qualityStatus: 'QUALIFIED',
    marker: `${tag}-over`,
  });
  await assignStage2Scan(api, {
    batchId: fixture.batchId,
    scanId: overScan.scan_id,
    ticketId: ticket.ticket_id,
    allocationType: 'OVER',
    quantity: 6,
    binId: fixture.binId,
  });
  const result = await apiOk(
    api.rawJson('POST', `/shipyard/inbound/receipt-batches/${fixture.batchId}/finalize`, {}),
    `最终入账 F113 可接收超收夹具 ${tag}`,
  );
  const exception = (result.exceptions || []).find(
    (item) => item.exception_type === 'OVER',
  );
  if (!exception) {
    throw new Error(`F113 超收夹具 ${tag} 未生成 OVER 异常：${JSON.stringify(result.exceptions || [])}`);
  }
  return { fixture, ticket, scan: overScan, exception, result };
}

export async function createClaimTargetTicket(api, { tag }) {
  const row = [...STAGE2_ROWS[0]];
  const fixture = await createStage2Fixture(api, { tag, rows: [row] });
  const ticket = fixture.ticketForLine('MAT-F104-LONG-001', 6);
  const scan = await uploadStage2Scan(api, {
    batchId: fixture.batchId,
    binId: fixture.binId,
    suffix: '3-1',
    quantity: 2,
    qualityStatus: 'QUALIFIED',
    marker: `${tag}-target`,
  });
  await assignStage2Scan(api, {
    batchId: fixture.batchId,
    scanId: scan.scan_id,
    ticketId: ticket.ticket_id,
    allocationType: 'NORMAL',
    quantity: 2,
    binId: fixture.binId,
  });
  await apiOk(
    api.rawJson('POST', `/shipyard/inbound/receipt-batches/${fixture.batchId}/finalize`, {}),
    `最终入账 F113 认领目标票货夹具 ${tag}`,
  );
  return { fixture, ticket, scan };
}

export async function getExceptionByApi(api, exceptionId) {
  return apiOk(
    api.rawGet(`/shipyard/inbound/exceptions/${exceptionId}`),
    `读取 F111 异常 ${exceptionId}`,
  );
}

export async function listExceptionsByApi(api, query = '') {
  return apiOk(
    api.rawGet(`/shipyard/inbound/exceptions?warehouse_id=1&limit=200${query}`),
    `读取 F111 异常列表${query}`,
  );
}

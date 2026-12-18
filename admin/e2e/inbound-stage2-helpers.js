import {
  INBOUND_HEADERS,
  PNG_MIME,
  apiOk,
  buildInboundXlsx,
  confirmManifestByApi,
  ensureShipConfigured,
  getManifestDetailByNo,
  previewManifestByApi,
  tinyPng,
} from './inbound-helpers.js';

// F104: stage 2 E2E fixtures. Stage 1 batches, scan pallets and stage 2
// assignment/finalization all use the public HTTP API (B101/B103); run.ps1
// restores the dev database after the suite.
export const STAGE2_LONG_ITEM = '超长名称的舷梯支架组件（带防滑踏板与护栏连接件）';
export const STAGE2_LONG_SPEC = '规格型号-超长-001-ABCDEFG-1234567890';

export const STAGE2_ROWS = [
  [1, 'H9909', 'H9909', 'MAT-F104-LONG-001', STAGE2_LONG_ITEM, 'D-001', STAGE2_LONG_ITEM, 6, 'DN-F104', 'PO-F104', '件', STAGE2_LONG_SPEC],
  [2, 'H9909', 'H9909', 'MAT-F104-LONG-002', '栏杆立柱', 'D-001', '栏杆立柱', 4, 'DN-F104', 'PO-F104', '件', 'S-2'],
  [3, 'H9909', 'H9909', 'MAT-F104-LONG-001', STAGE2_LONG_ITEM, 'D-001', STAGE2_LONG_ITEM, 2, 'DN-F104', 'PO-F104', '件', STAGE2_LONG_SPEC],
];

export async function createStage2Fixture(api, { tag, rows = STAGE2_ROWS }) {
  await ensureShipConfigured(api, {
    shipNo: 'H9909',
    engineeringNo: 'H9909',
    productionDrawingNo: 'D-001',
  });
  const manifestNo = `IN-F104-${tag}`;
  // The workbook bytes must be unique per fixture; the duplicate-file rule
  // hashes the uploaded bytes, not the manifest number. Delivery note / PO
  // are not part of the feature title, so varying them keeps the layout
  // fixture stable while avoiding a duplicate manifest hash.
  const uniqueRows = rows.map((row) => {
    const copy = [...row];
    copy[8] = `${copy[8] || 'DN'}-${tag}`;
    copy[9] = `${copy[9] || 'PO'}-${tag}`;
    return copy;
  });
  const preview = await previewManifestByApi(api, {
    buffer: buildInboundXlsx([INBOUND_HEADERS, ...uniqueRows]),
    fileName: `${tag}.xlsx`,
    manifestNo,
  });
  const manifestId = preview.manifest.manifest_id;
  await confirmManifestByApi(api, manifestId);
  const detail = await getManifestDetailByNo(api, manifestNo);
  const batchPayload = await apiOk(
    api.rawPost('/shipyard/inbound/receipt-batches', {
      warehouse_id: 1,
      manifest_id: manifestId,
      delivery_note_no: `DN-F104-${tag}`,
      arrival_date: '2026-12-18',
    }),
    `创建阶段 1 批次 ${tag}`,
  );
  const batchId = batchPayload.batch.batch_id;
  const binsPayload = await apiOk(
    api.rawGet('/shipyard/inbound/receiving-bins?warehouse_id=1'),
    '读取入库库位',
  );
  const bin = (binsPayload.bins || [])[0];
  if (!bin) throw new Error('仓库 1 没有可用库位，无法创建 F104 夹具');
  const ticketForLine = (materialCode, quantity) => {
    const line = (detail.lines || []).find(
      (row) => row.material_code === materialCode
        && Number(row.declared_quantity) === Number(quantity),
    );
    if (!line) {
      throw new Error(`找不到清单行 ${materialCode} / ${quantity}`);
    }
    const ticket = (detail.tickets || []).find(
      (row) => row.inbound_line_id === line.line_id,
    );
    if (!ticket) {
      throw new Error(`清单行 ${materialCode} 没有生成票货`);
    }
    return ticket;
  };
  return {
    manifestNo,
    manifestId,
    detail,
    batchId,
    binId: bin.bin_id,
    bin,
    ticketForLine,
  };
}

export async function uploadStage2Scan(api, {
  batchId,
  binId,
  suffix,
  quantity,
  qualityStatus = 'QUALIFIED',
  qualityReason = '',
  note = '',
  marker,
}) {
  const multipart = {
    actual_quantity: String(quantity),
    quality_status: qualityStatus,
    tag_suffix: suffix,
    physical_bin_id: String(binId),
    file: {
      name: `${marker || 'f104'}-${suffix}.png`,
      mimeType: PNG_MIME,
      buffer: tinyPng(`${marker || 'f104'}-${suffix}`),
    },
  };
  if (qualityReason) multipart.quality_reason = qualityReason;
  if (note) multipart.note = note;
  const payload = await apiOk(
    api.rawUpload(`/shipyard/inbound/receipt-batches/${batchId}/scan-pallets`, multipart),
    `上传阶段 1 扫描托盘 ${suffix}`,
  );
  return payload.scan_pallet;
}

export async function assignStage2Scan(api, {
  batchId,
  scanId,
  ticketId,
  allocationType = 'NORMAL',
  quantity,
  binId,
  qualityStatus = 'QUALIFIED',
}) {
  return apiOk(
    api.rawJson(
      'PUT',
      `/shipyard/inbound/receipt-batches/${batchId}/scan-pallets/${scanId}/assignment`,
      {
        allocation_type: allocationType,
        ticket_id: ticketId,
        quality_status: qualityStatus,
        actual_quantity: quantity,
        physical_bin_id: binId,
      },
    ),
    `阶段 2 分配扫描托盘 ${scanId}`,
  );
}

export async function getStage2BatchByApi(api, batchId) {
  return apiOk(
    api.rawGet(`/shipyard/inbound/receipt-batches/${batchId}`),
    `读取阶段 2 批次 ${batchId}`,
  );
}

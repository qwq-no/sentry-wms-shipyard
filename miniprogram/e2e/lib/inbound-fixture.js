'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { deflateRawSync } = require('node:zlib');

const WAREHOUSE_ID = 1;
const SHIP_NO = 'H415E5CF';
const ENGINEERING_NO = 'H415E5CF';
const PRODUCTION_DRAWING_NO = 'D-001';
const MANUFACTURER_NAME = '测试船舶配件有限公司';
const MATERIAL_CODE = 'MAT-B41-EVID';
const ITEM_NAME = '船用支架';
const ITEM_SPEC = 'S-B41';
const DECLARED_QUANTITY = 4;
const PALLET_SUFFIXES = ['1-1', '1-2'];
const PER_PALLET_QUANTITY = DECLARED_QUANTITY / PALLET_SUFFIXES.length;
const EXPECTED_FACTORY_PALLETS = {
  '1-1': 'FP-B41-001',
  '1-2': 'FP-B41-002',
};
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const INBOUND_HEADERS = [
  '序号',
  '船号',
  '工程号',
  '物料编码',
  '品名',
  '图号',
  '图名',
  '件数',
  '送货单号',
  'PO号',
  '单位',
  '型号规格',
  '托盘后缀',
];

const LABEL_FILES = {
  '1-1': path.resolve(__dirname, '../fixtures/label-H415E5CF-1-1.png'),
  '1-2': path.resolve(__dirname, '../fixtures/label-H415E5CF-1-2.png'),
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(data);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function columnName(index) {
  let value = index + 1;
  let name = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function buildInboundXlsx(rows, sheetName = 'M128两托夹具') {
  const sheetRows = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
      if (typeof value === 'number') {
        return `<c r="${ref}"><v>${value}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value ?? '')}</t></is></c>`;
    });
    return `<row r="${rowIndex + 1}">${cells.join('')}</row>`;
  }).join('');

  const width = rows.reduce((max, row) => Math.max(max, row.length), 1);
  const dimension = `A1:${columnName(width - 1)}${Math.max(rows.length, 1)}`;
  const entries = [
    {
      name: '[Content_Types].xml',
      content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        + '</Types>',
    },
    {
      name: '_rels/.rels',
      content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        + '</Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + `<sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets>`
        + '</workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
        + '</Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + `<dimension ref="${dimension}"/>`
        + `<sheetData>${sheetRows}</sheetData>`
        + '</worksheet>',
    },
  ];
  return zipBuffer(entries);
}

function fixtureToken() {
  return `M128-${Date.now().toString(36).toUpperCase()}-${Math.random()
    .toString(36)
    .slice(2, 7)
    .toUpperCase()}`;
}

async function loadPrerequisites(api) {
  const bindingQuery = new URLSearchParams({
    ship_no: SHIP_NO,
    active_only: 'true',
  });
  const bindings = await api.get(`/shipyard/bindings?${bindingQuery.toString()}`);
  const binding = (bindings.bindings || []).find(
    (row) => row.status === 'ACTIVE'
      && (!row.engineering_no || row.engineering_no === ENGINEERING_NO)
      && (!row.production_drawing_no
        || row.production_drawing_no === PRODUCTION_DRAWING_NO),
  );
  if (!binding) {
    throw new Error(
      `两托夹具前置失败：${SHIP_NO} 没有与 ${ENGINEERING_NO}/${PRODUCTION_DRAWING_NO}`
      + ' 兼容的 ACTIVE 船号绑定，未创建夹具',
    );
  }

  const mappingQuery = new URLSearchParams({
    warehouse_id: String(WAREHOUSE_ID),
    ship_no: SHIP_NO,
    active_only: 'true',
  });
  const mappings = await api.get(`/shipyard/zone-mappings?${mappingQuery.toString()}`);
  const mapping = (mappings.mappings || []).find(
    (row) => row.status === 'ACTIVE' && row.is_primary !== false,
  );
  if (!mapping || mapping.bin_id == null) {
    throw new Error(
      `两托夹具前置失败：${SHIP_NO} 没有 ACTIVE 主区域映射，未创建夹具`,
    );
  }
  return { binding, binId: Number(mapping.bin_id) };
}

async function createTwoPalletStockTicket(api, { labelFiles = LABEL_FILES } = {}) {
  const { binding, binId } = await loadPrerequisites(api);
  const token = fixtureToken();
  const manifestNo = `MINI-${token}`;
  const deliveryNoteNo = `DN-${token}`;
  const poNo = `PO-${token}`;
  const engineeringNo = binding.engineering_no || ENGINEERING_NO;
  const productionDrawingNo = binding.production_drawing_no || PRODUCTION_DRAWING_NO;
  const manufacturerName = binding.manufacturer_name || MANUFACTURER_NAME;
  const row = [
    1,
    SHIP_NO,
    engineeringNo,
    MATERIAL_CODE,
    ITEM_NAME,
    productionDrawingNo,
    ITEM_NAME,
    DECLARED_QUANTITY,
    deliveryNoteNo,
    poNo,
    '件',
    ITEM_SPEC,
    PALLET_SUFFIXES.join(','),
  ];

  const preview = await api.upload(
    '/shipyard/inbound/manifests/preview',
    {
      warehouse_id: WAREHOUSE_ID,
      manifest_no: manifestNo,
      manufacturer_name: manufacturerName,
    },
    {
      name: `${token}.xlsx`,
      mimeType: XLSX_MIME,
      buffer: buildInboundXlsx([INBOUND_HEADERS, row]),
    },
  );
  const manifestId = preview.manifest?.manifest_id;
  if (!manifestId) {
    throw new Error(`两托夹具预览失败：响应没有 manifest_id（${manifestNo}）`);
  }
  await api.post(`/shipyard/inbound/manifests/${manifestId}/confirm`, {});

  const detail = await api.getManifest(manifestId);
  const line = (detail.lines || []).find(
    (item) => item.material_code === MATERIAL_CODE,
  );
  const ticket = line
    ? (detail.tickets || []).find((item) => item.inbound_line_id === line.line_id)
    : null;
  if (!line || !ticket) {
    throw new Error(`两托夹具确认后没有生成 ${MATERIAL_CODE} 的票货（${manifestNo}）`);
  }

  const batchPayload = await api.post('/shipyard/inbound/receipt-batches', {
    warehouse_id: WAREHOUSE_ID,
    manifest_id: manifestId,
    delivery_note_no: deliveryNoteNo,
    arrival_date: new Date().toISOString().slice(0, 10),
  });
  const batchId = batchPayload.batch?.batch_id;
  if (!batchId) {
    throw new Error(`两托夹具创建入库批次失败：响应没有 batch_id（${manifestNo}）`);
  }

  for (const suffix of PALLET_SUFFIXES) {
    const labelPath = labelFiles[suffix];
    if (!labelPath || !fs.existsSync(labelPath)) {
      throw new Error(`两托夹具缺少吊牌图片：${suffix} (${labelPath || '未配置'})`);
    }
    const scanPayload = await api.upload(
      `/shipyard/inbound/receipt-batches/${batchId}/scan-pallets`,
      {
        actual_quantity: String(PER_PALLET_QUANTITY),
        quality_status: 'QUALIFIED',
        tag_suffix: suffix,
        physical_bin_id: String(binId),
      },
      {
        name: `${token}-${suffix}.png`,
        mimeType: 'image/png',
        buffer: fs.readFileSync(labelPath),
      },
    );
    const scan = scanPayload.scan_pallet;
    const scanId = scan?.scan_id;
    if (!scanId) {
      throw new Error(`两托夹具上传扫描托盘失败：响应没有 scan_id（${suffix}）`);
    }
    const fields = scan.recognition_fields || {};
    if (
      fields.batch_no !== 'H415E5CF-BATCH-1'
      || fields.factory_pallet_no !== EXPECTED_FACTORY_PALLETS[suffix]
    ) {
      throw new Error(
        `两托夹具扫描托盘 ${suffix} 的真实 OCR 字段不符合吊牌夹具：`
        + `status=${scan.recognition_status}, error=${JSON.stringify(scan.recognition_error || null)}, `
        + `fields=${JSON.stringify(fields)}`,
      );
    }
    await api.put(
      `/shipyard/inbound/receipt-batches/${batchId}/scan-pallets/${scanId}/assignment`,
      {
        allocation_type: 'NORMAL',
        ticket_id: ticket.ticket_id,
        quality_status: 'QUALIFIED',
        actual_quantity: PER_PALLET_QUANTITY,
        physical_bin_id: binId,
      },
    );
  }

  await api.post(`/shipyard/inbound/receipt-batches/${batchId}/finalize`, {});

  const finalized = await api.getTicket(ticket.ticket_id);
  const expectedSuffixes = [...(finalized.expected_tag_suffixes || [])].sort();
  const actualSuffixes = [...PALLET_SUFFIXES].sort();
  if (finalized.status !== 'IN_STOCK') {
    throw new Error(`两托夹具入账后票状态应为 IN_STOCK，实际为 ${finalized.status}`);
  }
  if (Number(finalized.on_hand_quantity) !== DECLARED_QUANTITY) {
    throw new Error(
      `两托夹具入账后数量应为 ${DECLARED_QUANTITY}，实际为 ${finalized.on_hand_quantity}`,
    );
  }
  if (Number(finalized.pallet_count) !== PALLET_SUFFIXES.length) {
    throw new Error(
      `两托夹具应有 ${PALLET_SUFFIXES.length} 个托盘，实际为 ${finalized.pallet_count}`,
    );
  }
  if (JSON.stringify(expectedSuffixes) !== JSON.stringify(actualSuffixes)) {
    throw new Error(
      `两托夹具预期后缀应为 ${actualSuffixes.join(',')}，实际为 ${expectedSuffixes.join(',')}`,
    );
  }
  const pallets = finalized.pallets || [];
  for (const suffix of PALLET_SUFFIXES) {
    const pallet = pallets.find((item) => item.tag_suffix === suffix);
    if (!pallet) {
      throw new Error(`两托夹具缺少托盘 ${suffix}`);
    }
    if (pallet.batch_no !== 'H415E5CF-BATCH-1') {
      throw new Error(
        `两托夹具托盘 ${suffix} 的批次号应为 H415E5CF-BATCH-1，实际为 ${pallet.batch_no}`,
      );
    }
    if (pallet.factory_pallet_no !== EXPECTED_FACTORY_PALLETS[suffix]) {
      throw new Error(
        `两托夹具托盘 ${suffix} 的托盘号应为 ${EXPECTED_FACTORY_PALLETS[suffix]}，`
        + `实际为 ${pallet.factory_pallet_no}`,
      );
    }
  }

  return {
    ticket: finalized,
    manifestId,
    manifestNo,
    batchId,
    binId,
  };
}

module.exports = { createTwoPalletStockTicket };

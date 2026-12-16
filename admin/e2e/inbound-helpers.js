import fs from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

// B89: shared fixture builders and HTTP read-back helpers for the inbound and
// acceptance E2E specs. Every write goes through the public API used by the
// SPA; run.ps1 restores the dev database after the run.

const FIXTURES_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
);

export const FIXTURES = {
  inboundManifest: path.join(FIXTURES_DIR, 'inbound-manifest.xlsx'),
  outboundManifest: path.join(FIXTURES_DIR, 'outbound-manifest.xlsx'),
  acceptanceImage: path.join(FIXTURES_DIR, 'acceptance-DN-559368D6.png'),
  labelImage: path.join(FIXTURES_DIR, 'label-H9909-1-3.png'),
};

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PNG_MIME = 'image/png';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM4ISf3HwAEugIEPlcfxwAAAABJRU5ErkJggg==',
  'base64',
);

let sequence = 0;

export function uniqueTag(prefix = 'e2e') {
  sequence += 1;
  return `${prefix}-${Date.now()}-${sequence}-${Math.random().toString(36).slice(2, 7)}`;
}

export function readFixture(filePath) {
  return fs.readFileSync(filePath);
}

export function readInboundManifestFixture() {
  return readFixture(FIXTURES.inboundManifest);
}

// Appending a ZIP archive comment changes the SHA-256 (so the server treats
// the upload as a new file) without touching the workbook entries. The parser
// reads the same rows; the duplicate-file rule still works on exact bytes.
export function inboundManifestVariant(marker) {
  const raw = readInboundManifestFixture();
  const eocd = raw.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('inbound fixture is not a ZIP archive');
  if (raw.readUInt16LE(eocd + 20) !== 0) {
    throw new Error('inbound fixture already has a ZIP comment');
  }
  const comment = Buffer.from(String(marker), 'utf8');
  const copy = Buffer.from(raw);
  copy.writeUInt16LE(comment.length, eocd + 20);
  return Buffer.concat([copy, comment]);
}

// Trailing bytes after IEND keep the PNG decodable (PIL verify/load ignores
// them) while giving each fixture a distinct SHA-256.
export function tinyPng(marker = 'e2e') {
  return Buffer.concat([TINY_PNG, Buffer.from(`\n${marker}`, 'utf8')]);
}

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
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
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

// Build a minimal valid XLSX from rows (first row is the header). Values that
// are numbers become numeric cells; everything else is an inline string. The
// parser accepts the same header aliases as the repository fixture.
export function buildInboundXlsx(rows, sheetName = 'E2E入库清单') {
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

  const escapeAttr = (value) => String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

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
        + `<sheets><sheet name="${escapeAttr(sheetName)}" sheetId="1" r:id="rId1"/></sheets>`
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

export const INBOUND_HEADERS = [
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
];

export async function apiOk(promise, label) {
  const response = await promise;
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} ${String(response.text || '').slice(0, 300)}`);
  }
  return response.body;
}

export async function findManifestByNo(api, manifestNo) {
  const body = await apiOk(
    api.rawGet('/shipyard/inbound/manifests?warehouse_id=1&limit=200'),
    '读取入库清单列表',
  );
  return (body.manifests || []).find((row) => row.manifest_no === manifestNo) || null;
}

export async function getManifestDetailByNo(api, manifestNo) {
  const manifest = await findManifestByNo(api, manifestNo);
  if (!manifest) throw new Error(`找不到入库清单 ${manifestNo}`);
  return apiOk(
    api.rawGet(`/shipyard/inbound/manifests/${manifest.manifest_id}`),
    `读取入库清单 ${manifestNo}`,
  );
}

export async function previewManifestByApi(api, {
  buffer,
  fileName,
  manifestNo,
  manufacturerName = '',
}) {
  const multipart = {
    warehouse_id: '1',
    file: { name: fileName, mimeType: XLSX_MIME, buffer },
  };
  if (manifestNo) multipart.manifest_no = manifestNo;
  if (manufacturerName) multipart.manufacturer_name = manufacturerName;
  return apiOk(
    api.rawUpload('/shipyard/inbound/manifests/preview', multipart),
    `预览入库清单 ${manifestNo || fileName}`,
  );
}

export async function confirmManifestByApi(api, manifestId, label = '确认入库清单') {
  return apiOk(
    api.rawPost(`/shipyard/inbound/manifests/${manifestId}/confirm`, {}),
    label,
  );
}

export async function createParsedManifestByApi(api, { marker, manifestNo }) {
  return previewManifestByApi(api, {
    buffer: inboundManifestVariant(marker),
    fileName: `${marker}.xlsx`,
    manifestNo,
  });
}

export async function createConfirmedManifestByApi(api, { marker, manifestNo }) {
  await ensureShipConfigured(api, {
    shipNo: 'H9909',
    engineeringNo: 'H9909',
    productionDrawingNo: 'D-001',
  });
  const preview = await createParsedManifestByApi(api, { marker, manifestNo });
  await confirmManifestByApi(api, preview.manifest.manifest_id);
  return preview.manifest;
}

export async function uploadAcceptanceByApi(api, {
  buffer,
  fileName,
  manifestId = null,
}) {
  const multipart = {
    warehouse_id: '1',
    file: { name: fileName, mimeType: PNG_MIME, buffer },
  };
  if (manifestId) multipart.manifest_id = manifestId;
  return apiOk(
    api.rawUpload('/shipyard/inbound/acceptance-sheets', multipart),
    `上传验收单 ${fileName}`,
  );
}

export async function reviseAcceptanceByApi(api, sheetId, body) {
  return apiOk(
    api.rawJson('PATCH', `/shipyard/inbound/acceptance-sheets/${sheetId}`, body),
    `修订验收单 ${sheetId}`,
  );
}

export async function getAcceptanceSheetByApi(api, sheetId) {
  return apiOk(
    api.rawGet(`/shipyard/inbound/acceptance-sheets/${sheetId}`),
    `读取验收单 ${sheetId}`,
  );
}

export async function listReceiptExceptionsByApi(api, query = '') {
  return apiOk(
    api.rawGet(`/shipyard/inbound/receipt-exceptions?warehouse_id=1&limit=200${query}`),
    '读取收货差异单',
  );
}

export async function closeReceiptExceptionByApi(api, exceptionId, resolution, note) {
  const body = { resolution };
  if (note) body.note = note;
  return apiOk(
    api.rawPost(
      `/shipyard/inbound/receipt-exceptions/${exceptionId}/close?warehouse_id=1`,
      body,
    ),
    `关闭差异单 ${exceptionId}`,
  );
}

export async function findExceptionForManifest(api, manifestId) {
  const body = await listReceiptExceptionsByApi(api, `&manifest_id=${manifestId}`);
  return (body.items || []).find((row) => row.manifest_id === manifestId) || null;
}

export async function ensureShipConfigured(api, {
  shipNo,
  engineeringNo,
  productionDrawingNo,
  manufacturerName = 'E2E 测试船舶配件有限公司',
}) {
  const bindingsBody = await apiOk(
    api.rawGet(
      `/shipyard/bindings?ship_no=${encodeURIComponent(shipNo)}&active_only=true`,
    ),
    `读取船号绑定 ${shipNo}`,
  );
  const bindings = bindingsBody.bindings || [];
  // Empty binding fields never conflict with a manifest value, so an active
  // binding that matches or leaves these two fields blank is already usable.
  const usableBinding = bindings.find(
    (row) => row.status === 'ACTIVE'
      && (!row.engineering_no || row.engineering_no === engineeringNo)
      && (!row.production_drawing_no
        || row.production_drawing_no === productionDrawingNo),
  );
  if (!usableBinding) {
    await apiOk(
      api.rawPost('/shipyard/bindings', {
        ship_no: shipNo,
        engineering_no: engineeringNo,
        production_drawing_no: productionDrawingNo,
        manufacturer_name: manufacturerName,
      }),
      `创建船号绑定 ${shipNo}`,
    );
  }

  const mappingsBody = await apiOk(
    api.rawGet(
      `/shipyard/zone-mappings?warehouse_id=1&ship_no=${encodeURIComponent(shipNo)}&active_only=true`,
    ),
    `读取船号区域映射 ${shipNo}`,
  );
  const mappings = mappingsBody.mappings || [];
  if (mappings.some((row) => row.status === 'ACTIVE' && row.is_primary !== false)) {
    return;
  }
  const binsBody = await apiOk(
    api.rawGet('/shipyard/inventory/bins?warehouse_id=1'),
    '读取库位列表',
  );
  const bin = (binsBody.bins || []).find((row) => row.is_active !== false);
  if (!bin) throw new Error('仓库 1 没有可用库位，无法创建船号区域映射');
  await apiOk(
    api.rawPost('/shipyard/zone-mappings', {
      warehouse_id: 1,
      bin_id: bin.bin_id,
      ship_no: shipNo,
      is_primary: true,
    }),
    `创建船号区域映射 ${shipNo}`,
  );
}

export async function createAcceptanceFixture(api, {
  tag,
  confirmed = false,
  items,
  fields = {},
  close = null,
}) {
  if (confirmed) {
    await ensureShipConfigured(api, {
      shipNo: 'H9909',
      engineeringNo: 'H9909',
      productionDrawingNo: 'D-001',
    });
  }
  const manifestNo = `IN-E2E-${tag}`;
  const preview = await createParsedManifestByApi(api, {
    marker: `${tag}-manifest`,
    manifestNo,
  });
  const manifestId = preview.manifest.manifest_id;
  if (confirmed) await confirmManifestByApi(api, manifestId);

  const upload = await uploadAcceptanceByApi(api, {
    buffer: tinyPng(`${tag}-sheet`),
    fileName: `${tag}-sheet.png`,
    manifestId,
  });
  const sheetId = upload.sheet.sheet_id;
  const revision = {};
  if (Object.keys(fields).length > 0) revision.fields = fields;
  if (Array.isArray(items)) revision.items = items;
  if (Object.keys(revision).length > 0) {
    revision.revision_note = `E2E 夹具 ${tag}`;
    await reviseAcceptanceByApi(api, sheetId, revision);
  }

  let exception = null;
  if (confirmed) {
    exception = await findExceptionForManifest(api, manifestId);
    if (!exception) throw new Error(`差异单未生成：${manifestNo}`);
    if (close) {
      await closeReceiptExceptionByApi(api, exception.exception_id, close.resolution, close.note);
      exception = await findExceptionForManifest(api, manifestId);
    }
  }
  return {
    manifestNo,
    manifestId,
    sheetId,
    upload,
    exception,
  };
}

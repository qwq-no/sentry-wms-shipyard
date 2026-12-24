'use strict';

const { deflateRawSync } = require('node:zlib');
const { uniqueSuffix } = require('./api');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  entries.forEach(({ name, content }) => {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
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
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  });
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
  return String(value ?? '')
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

// Minimal XLSX writer for the prewarehouse public import endpoint. The parser
// accepts inline strings, so no shared-strings table is needed.
function buildPrewarehouseXlsx(rows, sheetName = '现场实收E2E') {
  const sheetRows = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
      if (typeof value === 'number') {
        return `<c r="${ref}"><v>${value}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
    });
    return `<row r="${rowIndex + 1}">${cells.join('')}</row>`;
  }).join('');
  const width = rows.reduce((max, row) => Math.max(max, row.length), 1);
  const dimension = `A1:${columnName(width - 1)}${Math.max(rows.length, 1)}`;
  return zipBuffer([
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
        + `<dimension ref="${dimension}"/><sheetData>${sheetRows}</sheetData>`
        + '</worksheet>',
    },
  ]);
}

async function listAllPrewarehouseGroups(api, warehouseId) {
  const rows = [];
  let offset = 0;
  while (true) {
    const page = await api.listPrewarehousePalletGroups(warehouseId, { limit: 200, offset });
    const groups = Array.isArray(page.pallet_groups) ? page.pallet_groups : [];
    rows.push(...groups);
    offset += groups.length;
    if (!groups.length) break;
    const total = Number(page.total);
    if (Number.isFinite(total)) {
      if (offset >= total) break;
    } else if (groups.length < 200) {
      break;
    }
  }
  return rows;
}

async function createPrewarehouseFixture(api, { warehouseId = 1 } = {}) {
  const tag = uniqueSuffix('P138');
  const shipNo = `H-${tag}`;
  const palletNo = `P-${tag}`;
  const actualStorageLocation = `M138-LOC-${tag}`;
  const sourceStorageLocation = `SOURCE-LOC-${tag}`;
  const note = `M138 现场实收 ${tag}`;
  const expectedItems = [
    {
      item_name: `M138实收物资甲-${tag}`,
      unit: '件',
      listed_quantity: '4',
      actual_quantity: '3.5',
      inventory_quantity: '3.5',
      difference_quantity: '0.5',
    },
    {
      item_name: `M138实收物资乙-${tag}`,
      unit: '件',
      listed_quantity: '6',
      actual_quantity: '0',
      inventory_quantity: '0',
      difference_quantity: '6',
    },
  ];
  const rows = [
    ['工程号（船号）', '托盘号', '图号', '物资名称', '单位', '到货数量', '存放位置'],
    [shipNo, palletNo, `D-${tag}-A`, expectedItems[0].item_name, '件', 4, sourceStorageLocation],
    [shipNo, palletNo, `D-${tag}-B`, expectedItems[1].item_name, '件', 6, sourceStorageLocation],
  ];
  const fileName = `prewarehouse-${tag}.xlsx`;
  const imported = await api.upload(
    '/shipyard/prewarehouse/imports',
    { warehouse_id: warehouseId },
    { name: fileName, mimeType: XLSX_MIME, buffer: buildPrewarehouseXlsx(rows, '现场实收E2E') },
  );
  const groups = await listAllPrewarehouseGroups(api, warehouseId);
  const group = groups.find((item) => item.ship_no === shipNo && item.pallet_no === palletNo);
  if (!group) {
    throw new Error(`导入前置仓夹具后找不到托盘组 ${shipNo}/${palletNo}`);
  }
  return {
    importId: imported.import_id,
    groupId: group.group_id,
    shipNo,
    palletNo,
    fileName,
    actualStorageLocation,
    sourceStorageLocation,
    note,
    expectedItems,
    imported,
  };
}

module.exports = {
  buildPrewarehouseXlsx,
  createPrewarehouseFixture,
  listAllPrewarehouseGroups,
};

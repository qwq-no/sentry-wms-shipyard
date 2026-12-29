import { Buffer } from 'node:buffer';
import { deflateRawSync } from 'node:zlib';

// F228 demo-only fixtures. Everything here is synthetic: no customer files,
// no real contact details. The daily-needs workbook intentionally mirrors the
// real sample structure (multiple sheets, a header-less site-status column,
// blank cells and resource/worker columns).

function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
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

function sheetXml(rows) {
  const sheetRows = rows.map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      if (value === null || value === undefined || value === '') return '';
      const ref = `${columnName(columnIndex)}${rowIndex + 1}`;
      if (typeof value === 'number') {
        return `<c r="${ref}"><v>${value}</v></c>`;
      }
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
    }).filter(Boolean).join('');
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${sheetRows}</sheetData>`
    + '</worksheet>';
}

export function multiSheetXlsx(sheets) {
  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + sheets.map((_, index) => (
      `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )).join('')
    + '</Types>';
  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>';
  const workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets>'
    + sheets.map((sheet, index) => (
      `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`
    )).join('')
    + '</sheets></workbook>';
  const workbookRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + sheets.map((_, index) => (
      `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`
    )).join('')
    + '</Relationships>';
  const entries = [
    { name: '[Content_Types].xml', content: contentTypes },
    { name: '_rels/.rels', content: rootRels },
    { name: 'xl/workbook.xml', content: workbook },
    { name: 'xl/_rels/workbook.xml.rels', content: workbookRels },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      content: sheetXml(sheet.rows),
    })),
  ];
  return zipBuffer(entries);
}

// Header row mirrors the real sample: the column between 工单状态 and 申请人
// has no header and maps to arrival_status (site status).
export const DAILY_DEMO_HEADERS = [
  '工程号', '分段号', '托盘号', '托盘名称', '工单状态', null,
  '申请人', '部门', '配送地址', '联系人', '手机号', '需求时间',
  '配送资源1', '配送员1', '配送资源2', '配送员2', '配送资源3', '配送员3',
  '确认人', '完成时间', '确认状态',
];

export function makeDemoBatch() {
  const tag = `D228-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const ship = `H-${tag}`;
  const note = `DN-${tag}`;
  const make = (key, pallet, drawing, item, spec, qty, location) => ({
    key,
    ship_no: ship,
    pallet_no: pallet,
    description: spec,
    drawing_no: `D-${key}-${tag}`,
    item_name: `${item}-${tag}`,
    material_spec: spec,
    unit: '件',
    quantity: String(qty),
    delivery_note_no: note,
    storage_location: location,
    purchase_order_no: `PO-${key}-${tag}`,
    change_order_no: `CO-${key}-${tag}`,
    supplier: `演示供应商-${tag}`,
    received_date: '2026-12-29',
    remark: `F228演示批次-${tag}-${key}`,
  });
  const rows = {
    a: make('A', `P-A-${tag}`, 'D-A', '物资甲', `规格-A-${tag}`, 5, `LOC-A-${tag}`),
    b: make('B', `P-B-${tag}`, 'D-B', '物资乙', `规格-B-${tag}`, 3, `LOC-B-${tag}`),
    m: make('M', `P-M-${tag}`, 'D-M', '物资丙', `规格-M-${tag}`, 4, `LOC-M-${tag}`),
    k: make('K', `P-K-${tag}`, 'D-K', '移库物资', `规格-K-${tag}`, 2, `LOC-K-${tag}`),
  };
  const daily = (index, overrides = {}) => ({
    ship_no: ship,
    pallet_no: `DPAL-${index}-${tag}`,
    section_no: `SEC-${index}-${tag}`,
    pallet_name: `演示托盘-${index}`,
    work_order_status: '待开工',
    arrival_status: '',
    applicant_name: `演示申请人-${index}`,
    department: '前置仓演示部',
    delivery_address: `启东前置仓 ${index} 号门（演示）`,
    contact_name: `演示联系人-${index}`,
    contact_phone: `1380000000${index}`,
    demand_window_text: '2026-12-30 上午',
    resource1: '',
    worker1: '',
    resource2: '',
    worker2: '',
    resource3: '',
    worker3: '',
    confirmed_by: '',
    completed_at: '',
    confirmation_status: '未确认',
    ...overrides,
  });
  const dailyRows = {
    d1: daily(1, {
      applicant_name: '',
      delivery_address: '',
    }),
    // Same valid pair twice -> backend keeps one pair and emits an
    // assignment_duplicate warning (a safe, benign warning for the demo).
    d2: daily(2, {
      resource1: '演示叉车A',
      worker1: '演示配送员甲',
      resource2: '演示叉车A',
      worker2: '演示配送员甲',
    }),
    // Split across two sheets: sheet 管电 lacks address/contact/phone, sheet
    // 铁舾 supplies them. Empty cells never overwrite non-empty cells.
    d3: daily(3, {
      applicant_name: '演示申请人丙',
      department: '舾装部',
      delivery_address: '',
      contact_name: '',
      contact_phone: '',
      work_order_status: '已派工',
    }),
    d4: daily(4, {
      applicant_name: '演示申请人丁',
      department: '管电部',
      work_order_status: '施工中',
      arrival_status: '已到厂',
      resource1: '演示叉车C',
      worker1: '演示配送员乙',
      confirmation_status: '已确认',
      confirmed_by: '演示确认人',
    }),
  };
  return {
    tag,
    created_at: new Date().toISOString(),
    warehouse_id: 3,
    warehouse_code: 'DEMO-QD',
    ship_no: ship,
    delivery_note_no: note,
    file_name: `F228全链路演示-${tag}.xlsx`,
    daily_file_name: `F228日需表-${tag}.xlsx`,
    rows,
    order: ['a', 'b', 'm', 'k'],
    daily_rows: dailyRows,
    daily_need_ids: {},
    base_report: null,
    base_daily_summary: null,
    orders: {},
    daily_needs: {},
    locations: {},
    steps: [],
  };
}

function rowForHeaders(row, overrides = {}) {
  const data = { ...row, ...overrides };
  return DAILY_DEMO_HEADERS.map((header) => {
    if (header === null) return data.arrival_status ?? '';
    const keys = {
      '工程号': 'ship_no',
      '分段号': 'section_no',
      '托盘号': 'pallet_no',
      '托盘名称': 'pallet_name',
      '工单状态': 'work_order_status',
      '申请人': 'applicant_name',
      '部门': 'department',
      '配送地址': 'delivery_address',
      '联系人': 'contact_name',
      '手机号': 'contact_phone',
      '需求时间': 'demand_window_text',
      '配送资源1': 'resource1',
      '配送员1': 'worker1',
      '配送资源2': 'resource2',
      '配送员2': 'worker2',
      '配送资源3': 'resource3',
      '配送员3': 'worker3',
      '确认人': 'confirmed_by',
      '完成时间': 'completed_at',
      '确认状态': 'confirmation_status',
    };
    return data[keys[header]] ?? '';
  });
}

export function buildDailyNeedsXlsx(batch) {
  const rows = batch.daily_rows;
  const supplement = {
    ship_no: rows.d3.ship_no,
    pallet_no: rows.d3.pallet_no,
    demand_window_text: rows.d3.demand_window_text,
    delivery_address: '启东前置仓 3 号门（合并补充）',
    contact_name: '演示联系人丙',
    contact_phone: '13800000003',
  };
  return multiSheetXlsx([
    {
      name: '管电',
      rows: [
        DAILY_DEMO_HEADERS,
        rowForHeaders(rows.d1),
        rowForHeaders(rows.d2),
        rowForHeaders(rows.d3),
      ],
    },
    {
      name: '铁舾',
      rows: [
        DAILY_DEMO_HEADERS,
        rowForHeaders(supplement),
        rowForHeaders(rows.d4),
      ],
    },
  ]);
}

import { multiSheetXlsx } from './prewarehouse-demo-fixtures.js';

// F234 demo-only fixtures. Everything here is synthetic but uses the same
// realistic value formats as the rebuilt DEMO-QD data set (H1405 / D20 / D20FP...,
// QD-TH-... source documents, real-looking names). No customer files, no PII,
// and no test tags. The recording writes these files into DEMO-QD (warehouse 3)
// through the real UI and keeps the resulting data for the mini-program
// screenshots and the manual.

export const OUTBOUND_234_HEADERS = [
  '序号', '工程号', '托盘号', '物资描述', '数量', '单位', '保管员', '备注',
];

// 需求导入 xlsx 与真实样表同构：第 6 列无表头，映射现场状态。
export const DAILY_234_HEADERS = [
  '工程号', '分段号', '托盘号', '托盘名称', '工单状态', null,
  '申请人', '部门', '配送地址', '联系人', '手机号', '需求时间',
  '配送资源1', '配送员1', '配送资源2', '配送员2', '确认人', '完成时间', '确认状态',
];

export const DEMO234 = Object.freeze({
  warehouseId: 3,
  warehouseCode: 'DEMO-QD',
  // Main flow: a new, unconfirmed requirement imported and confirmed in the UI.
  outboundFile: '出库需求-20261229-06.xlsx',
  outboundSourceNo: 'QD-TH-20261229-06',
  // Withdraw sample: order QD-TH-20261229-05 already exists in DEMO-QD
  // (imported with this same synthetic fixture as 出库需求-20261229-05.xlsx)
  // and is confirmed via the real API, then withdrawn through the web UI.
  withdrawFile: '出库需求-20261229-05.xlsx',
  withdrawSourceNo: 'QD-TH-20261229-05',
  dailyFile: '日需表-20261229.xlsx',
  // Whole-pallet requirements matched exactly to DEMO-QD in-stock objects.
  outboundLines: [
    {
      sequence: 1,
      ship_no: 'H1405',
      pallet_no: 'D20FP140146',
      material_spec: '管支架',
      quantity: 4,
      unit: '件',
      keeper: '袁继忠',
      remark: '整托出库，随车配送',
    },
  ],
  withdrawLines: [
    {
      sequence: 1,
      ship_no: 'H1405',
      pallet_no: 'D20FP140143',
      material_spec: '铁舾件',
      quantity: 6,
      unit: '件',
      keeper: '袁继忠',
      remark: '整托出库，随车配送',
    },
    {
      sequence: 2,
      ship_no: 'H1615',
      pallet_no: '124FE110122',
      material_spec: '管支架',
      quantity: 6,
      unit: '件',
      keeper: '袁继忠',
      remark: '整托出库，随车配送',
    },
  ],
});

export function buildOutbound234Xlsx({
  sourceDocumentNo,
  sourceDate = '2026-12-29',
  lines,
}) {
  const rows = [
    ['', '发放日期', '', '启东前置仓发货单', '', '', '', '单号'],
    ['', sourceDate, '', '', '', '', '', sourceDocumentNo],
    OUTBOUND_234_HEADERS,
    ...lines.map((line) => [
      line.sequence,
      line.ship_no,
      line.pallet_no,
      line.material_spec,
      line.quantity,
      line.unit,
      line.keeper,
      line.remark,
    ]),
  ];
  return multiSheetXlsx([{ name: '出库导入', rows }]);
}

function dailyRow(values) {
  return DAILY_234_HEADERS.map((header) => {
    if (header === null) return values.arrival_status ?? '';
    return values[header] ?? '';
  });
}

export function daily234Rows() {
  // One clean new need + one new need whose worker is not in the enabled
  // master data, so the import result shows a genuine warning to handle.
  return [
    {
      '工程号': 'H1405',
      '分段号': 'D20',
      '托盘号': 'D20FP140148',
      '托盘名称': 'D20区域管电托盘表(C)',
      '工单状态': '已完工',
      arrival_status: '前置仓',
      '申请人': '陈志明',
      '部门': '船装部管电车间',
      '配送地址': 'H1405船 D20分段 船坞东侧',
      '联系人': '陈志明',
      '手机号': '13900000006',
      '需求时间': '12月30日 上午',
      '配送资源1': '5T叉车',
      '配送员1': '陈海峰',
    },
    {
      '工程号': 'H1615',
      '分段号': '126',
      '托盘号': '126FE110141',
      '托盘名称': '126区域管电托盘表(B)',
      '工单状态': '已完工',
      arrival_status: '前置仓',
      '申请人': '陆晓峰',
      '部门': '船装部管电车间',
      '配送地址': 'H1615船 126分段 2号平台',
      '联系人': '陆晓峰',
      '手机号': '13900000007',
      '需求时间': '12月31日 下午',
      '配送资源1': '5T叉车',
      '配送员1': '王海',
    },
  ];
}

export function buildDaily234Xlsx() {
  const rows = daily234Rows();
  return multiSheetXlsx([
    {
      name: '管电',
      rows: [DAILY_234_HEADERS, ...rows.map((row) => dailyRow(row))],
    },
  ]);
}

export function makeDemo234Batch() {
  return {
    createdAt: new Date().toISOString(),
    warehouseId: DEMO234.warehouseId,
    warehouseCode: DEMO234.warehouseCode,
    files: {
      outbound: DEMO234.outboundFile,
      withdraw: DEMO234.withdrawFile,
      daily: DEMO234.dailyFile,
    },
    sourceDocumentNos: {
      outbound: DEMO234.outboundSourceNo,
      withdraw: DEMO234.withdrawSourceNo,
    },
    orders: {},
    dailyNeeds: {},
    counts: {},
    steps: [],
  };
}

const { formatQuantity } = require('./quantity');

const TICKET_STATUS_ROLES = [
  'SHIPYARD_MANAGER',
  'RECEIVER',
  'OUTBOUND',
  'VIEWER',
  'ADMIN',
];

const SUFFIX_STATUS_LABELS = {
  IN_STOCK: '已入库',
  EXCEPTION: '异常',
  PENDING: '待确认',
  NOT_ARRIVED: '未到',
  OUTBOUND: '已出库',
};

const SUFFIX_STATUS_CLASSES = {
  IN_STOCK: 'chip-success',
  EXCEPTION: 'chip-danger',
  PENDING: 'chip-warning',
  NOT_ARRIVED: 'chip-warning',
  OUTBOUND: 'chip-info',
};

const EXCEPTION_TYPE_LABELS = {
  UNQUALIFIED: '不合格',
  OVER: '超收',
  SHORTAGE: '缺件',
  NO_TICKET: '无票',
};

const QUALITY_LABELS = {
  QUALIFIED: '合格',
  UNQUALIFIED: '不合格',
};

const RECORD_SOURCE_LABELS = {
  FORMAL_PALLET: '正式托盘',
  STAGE1_SCAN: '阶段1扫描',
  EXPECTED: '预计后缀',
  SHORTAGE: '缺件',
};

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function shortNo(value) {
  const raw = text(value);
  if (!raw) return '';
  return raw.length > 8 ? `…${raw.slice(-8)}` : raw;
}

function ticketFeature(ticket = {}) {
  const primary = [
    [text(ticket.manufacturer_name), '厂家'],
    [text(ticket.ship_no), '船号'],
    [text(ticket.engineering_no), '工程'],
    [text(ticket.production_drawing_no), '图号'],
  ]
    .filter(([value]) => value)
    .map(([value, label]) => `${label} ${value}`);
  const secondary = [
    [text(ticket.material_code), '物料'],
    [text(ticket.item_name), '品名'],
    [text(ticket.item_spec), '规格'],
  ]
    .filter(([value]) => value)
    .map(([value, label]) => `${label} ${value}`);
  const all = [...primary, ...secondary];
  const ticketNo = text(ticket.ticket_no);
  if (all.length) {
    const title = primary.length ? primary.join(' · ') : secondary.join(' · ');
    const subtitleParts = primary.length ? secondary : [];
    if (ticketNo) subtitleParts.push(ticketNo);
    return {
      feature_title: title,
      feature_subtitle: subtitleParts.join(' · '),
      feature_fallback: false,
    };
  }
  const fallback = ticketNo
    || (ticket.ticket_id ? `票货 ${shortNo(ticket.ticket_id)}` : '票货');
  return {
    feature_title: fallback,
    feature_subtitle: '',
    feature_fallback: true,
  };
}

function exceptionLabels(codes) {
  const list = Array.isArray(codes) ? codes : [];
  const labels = [];
  list.forEach((code) => {
    const label = EXCEPTION_TYPE_LABELS[text(code).toUpperCase()] || '其他异常';
    if (!labels.includes(label)) labels.push(label);
  });
  return labels;
}

function suffixView(entry = {}, index = 0, occurrence = {}) {
  const status = text(entry.status).toUpperCase();
  const suffix = text(entry.tag_suffix);
  const qualityStatus = text(entry.quality_status).toUpperCase();
  const exceptionTypes = (Array.isArray(entry.exception_types)
    ? entry.exception_types
    : [])
    .map((code) => text(code).toUpperCase())
    .filter(Boolean);
  const exceptionLabelsList = exceptionLabels(exceptionTypes);
  const hasQuantity = entry.actual_quantity !== null
    && entry.actual_quantity !== undefined
    && text(entry.actual_quantity) !== '';
  const duplicateCount = Number(occurrence.count) || 1;
  const rowKey = [
    suffix || 'none',
    text(entry.record_source) || 'unknown',
    text(entry.scan_id) || text(entry.pallet_id) || index,
    index,
  ].join('-');
  return {
    ...entry,
    row_key: rowKey,
    suffix_text: suffix || '无后缀',
    suffix_missing: !suffix,
    status_key: status || 'UNKNOWN',
    status_label: SUFFIX_STATUS_LABELS[status] || '状态未知',
    status_class: SUFFIX_STATUS_CLASSES[status] || '',
    exception_types: exceptionTypes,
    exception_labels: exceptionLabelsList,
    exception_text: exceptionLabelsList.join('、'),
    has_exceptions: exceptionLabelsList.length > 0,
    actual_quantity_text: formatQuantity(entry.actual_quantity),
    has_quantity: hasQuantity,
    quality_label: QUALITY_LABELS[qualityStatus] || '',
    location_text: text(entry.location_path) || '未记录库位',
    source_label: RECORD_SOURCE_LABELS[text(entry.record_source).toUpperCase()] || '',
    is_duplicate: duplicateCount > 1,
    suffix_count: duplicateCount,
    occurrence_text: duplicateCount > 1
      ? `同后缀 ${Number(occurrence.index) || 1}/${duplicateCount}`
      : '',
  };
}

function suffixViews(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const counts = new Map();
  list.forEach((entry) => {
    const key = text(entry?.tag_suffix) || '__none__';
    counts.set(key, (counts.get(key) || 0) + 1);
  });
  const seen = new Map();
  return list.map((entry, index) => {
    const key = text(entry?.tag_suffix) || '__none__';
    const occurrenceIndex = (seen.get(key) || 0) + 1;
    seen.set(key, occurrenceIndex);
    return suffixView(entry, index, {
      count: counts.get(key) || 1,
      index: occurrenceIndex,
    });
  });
}

function ticketView(ticket = {}) {
  const features = ticketFeature(ticket);
  const suffixes = suffixViews(ticket.suffixes);
  const exceptionTypeLabels = exceptionLabels(ticket.exception_types);
  return {
    ...ticket,
    ...features,
    ticket_no_text: text(ticket.ticket_no)
      || (ticket.ticket_id ? `票货 ${shortNo(ticket.ticket_id)}` : '票货'),
    declared_quantity_text: formatQuantity(ticket.declared_quantity),
    received_quantity_text: formatQuantity(ticket.received_quantity),
    on_hand_quantity_text: formatQuantity(ticket.on_hand_quantity),
    shortage_quantity_text: formatQuantity(ticket.shortage_quantity),
    exception_labels: exceptionTypeLabels,
    exception_text: exceptionTypeLabels.join('、'),
    has_exceptions: exceptionTypeLabels.length > 0,
    suffixes,
    suffix_count: suffixes.length,
  };
}

function ticketList(payload = {}) {
  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const items = rawItems.map((item) => ticketView(item));
  const limit = Number(payload.limit) > 0 ? Number(payload.limit) : 50;
  const offset = Number(payload.offset) >= 0 ? Number(payload.offset) : 0;
  const total = Number(payload.total) >= 0 ? Number(payload.total) : items.length;
  return { items, limit, offset, total };
}

function statusErrorMessage(error) {
  const statusCode = Number(error?.statusCode) || 0;
  if (statusCode === 401) return '登录已过期，请重新登录';
  if (statusCode === 403) return '当前账号无权查看该仓库的票货状态';
  if (statusCode === 404) return '票货状态服务暂不可用，请确认服务已更新';
  if (statusCode === 0 || error?.networkError) {
    return '网络连接失败，请检查网络后重试';
  }
  if (statusCode === 400) return '仓库参数不正确，请返回重新选择仓库';
  return '加载票货状态失败，请稍后重试';
}

module.exports = {
  EXCEPTION_TYPE_LABELS,
  QUALITY_LABELS,
  RECORD_SOURCE_LABELS,
  SUFFIX_STATUS_CLASSES,
  SUFFIX_STATUS_LABELS,
  TICKET_STATUS_ROLES,
  exceptionLabels,
  shortNo,
  statusErrorMessage,
  suffixView,
  suffixViews,
  ticketFeature,
  ticketList,
  ticketView,
};

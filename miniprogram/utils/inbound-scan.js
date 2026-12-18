const { formatQuantity } = require('./quantity');
const { formatBeijing } = require('./time');

const SCAN_ROLES = ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN'];
const EDIT_ROLES = ['SHIPYARD_MANAGER', 'ADMIN'];
const QUALITY_STATUSES = ['QUALIFIED', 'UNQUALIFIED'];

const SOURCE_LABELS = {
  MANIFEST: '清单批次',
  NO_TICKET: '无票批次',
};

const STATUS_LABELS = {
  OPEN: '登记中',
  VOID: '已作废',
  FINALIZED: '已入账',
};

const QUALITY_LABELS = {
  QUALIFIED: '合格',
  UNQUALIFIED: '不合格',
};

const SCAN_STATUS_LABELS = {
  SCANNED: '已登记',
  VOID: '已作废',
};

const RECOGNITION_STATUS_LABELS = {
  MATCHED: '已识别',
  NEEDS_REVIEW: '待复核',
  FAILED: '识别失败',
};

const RECOGNITION_FIELD_LABELS = {
  tag_suffix: '后缀',
  ship_no: '船号',
  engineering_no: '工程号',
  production_drawing_no: '图号',
  material_code: '物料',
  item_name: '品名',
  item_spec: '规格',
  label_quantity: '吊牌件数',
  batch_no: '批次',
};

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function names(value) {
  if (!Array.isArray(value)) return '';
  return value.map(text).filter(Boolean).join('、');
}

function shortNo(value) {
  const raw = text(value);
  if (!raw) return '';
  return raw.length > 8 ? `…${raw.slice(-8)}` : raw;
}

function manifestFeature(manifest = {}) {
  const parts = [];
  const manufacturers = names(manifest.manufacturer_names);
  const ships = names(manifest.ship_nos);
  const deliveryNotes = names(manifest.delivery_note_nos);
  if (manufacturers) parts.push(`厂家 ${manufacturers}`);
  if (ships) parts.push(`船号 ${ships}`);
  if (deliveryNotes) parts.push(`送货单 ${deliveryNotes}`);
  const fallback = text(manifest.source_file_name)
    || shortNo(manifest.manifest_no)
    || '未命名清单';
  return {
    feature_title: parts.length ? parts.join(' · ') : fallback,
    feature_fallback: !parts.length,
  };
}

function decorateManifest(manifest = {}) {
  return {
    ...manifest,
    ...manifestFeature(manifest),
  };
}

function ticketLineMap(lines = []) {
  const byId = new Map();
  (Array.isArray(lines) ? lines : []).forEach((line) => {
    if (line && line.line_id) byId.set(line.line_id, line);
  });
  return byId;
}

function ticketFeature(ticket = {}, line = {}) {
  const features = [
    [text(line.ship_no), '船号'],
    [text(line.engineering_no), '工程'],
    [text(line.production_drawing_no || line.drawing_name), '图号'],
    [text(line.material_code), '物料'],
    [text(line.item_name), '品名'],
    [text(line.item_spec), '规格'],
  ]
    .filter(([value]) => value)
    .map(([value, label]) => `${label} ${value}`);
  const ticketNo = text(ticket.ticket_no);
  if (features.length) {
    return {
      feature_title: features.join(' · '),
      feature_subtitle: ticketNo,
      feature_fallback: false,
    };
  }
  const fallback = [
    ticketNo,
    text(ticket.item_name),
    text(ticket.item_spec),
  ].filter(Boolean);
  return {
    feature_title: fallback[0] || '票货',
    feature_subtitle: fallback.slice(1).join(' · '),
    feature_fallback: true,
  };
}

function decorateTicketFeatures(ticket = {}, line = {}) {
  return {
    ...ticket,
    ...ticketFeature(ticket, line),
  };
}

function decorateManifestPayload(payload = {}) {
  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  const byLineId = ticketLineMap(lines);
  const tickets = (Array.isArray(payload.tickets) ? payload.tickets : []).map(
    (ticket) => decorateTicketFeatures(
      ticket,
      byLineId.get(ticket?.inbound_line_id) || {},
    ),
  );
  return {
    ...payload,
    manifest: decorateManifest(payload.manifest || {}),
    tickets,
  };
}

function findOpenBatch(batches, criteria = {}) {
  const source = criteria.source;
  const manifestId = text(criteria.manifestId || criteria.manifest_id);
  const deliveryNoteNo = text(criteria.deliveryNoteNo || criteria.delivery_note_no);
  return (Array.isArray(batches) ? batches : []).find((batch) => {
    if (!batch || batch.status !== 'OPEN') return false;
    if (source === 'MANIFEST') {
      return Boolean(manifestId) && text(batch.manifest_id) === manifestId;
    }
    if (source === 'NO_TICKET') {
      return text(batch.source) === 'NO_TICKET'
        && Boolean(deliveryNoteNo)
        && text(batch.delivery_note_no) === deliveryNoteNo;
    }
    return false;
  }) || null;
}

function batchTitle(batch = {}) {
  if (text(batch.source) === 'NO_TICKET') {
    const deliveryNote = text(batch.delivery_note_no);
    return deliveryNote ? `送货单 ${deliveryNote}` : '无票批次';
  }
  return text(batch.manifest_no)
    || shortNo(batch.manifest_id)
    || '清单批次';
}

function batchView(batch = {}) {
  return {
    ...batch,
    title: batchTitle(batch),
    source_label: SOURCE_LABELS[batch.source] || batch.source || '批次',
    status_label: STATUS_LABELS[batch.status] || batch.status || '',
    scan_count_text: formatQuantity(batch.scan_pallet_count, '0'),
    created_at_text: formatBeijing(batch.created_at),
    can_scan: batch.status === 'OPEN' && !batch.finalized,
  };
}

function normalizeScanSuffix(value) {
  const raw = text(value);
  if (!raw) return '';
  const parts = raw.split('-');
  if (
    parts.length !== 2
    || !parts.every((part) => /^\d+$/.test(part) && Number(part) > 0)
    || raw.length > 32
  ) return '';
  return raw;
}

function validateScanForm(input = {}) {
  const rawQuantity = text(input.actual_quantity ?? input.quantity);
  if (!/^\d+$/.test(rawQuantity) || Number(rawQuantity) <= 0) {
    return { ok: false, message: '实际件数必须为大于 0 的整数' };
  }
  const qualityStatus = text(input.quality_status || input.qualityStatus).toUpperCase();
  if (!QUALITY_STATUSES.includes(qualityStatus)) {
    return { ok: false, message: '请确认是否合格' };
  }
  const reason = text(input.quality_reason ?? input.reason);
  if (qualityStatus === 'UNQUALIFIED' && !reason) {
    return { ok: false, message: '不合格时必须填写原因' };
  }
  if (reason.length > 500) {
    return { ok: false, message: '原因不能超过 500 个字符' };
  }
  const suffix = normalizeScanSuffix(input.tag_suffix ?? input.suffix);
  if (text(input.tag_suffix ?? input.suffix) && !suffix) {
    return { ok: false, message: '托盘后缀必须使用 1-1 这样的格式' };
  }
  const note = text(input.note);
  if (note.length > 500) {
    return { ok: false, message: '备注不能超过 500 个字符' };
  }
  const rawBin = text(input.physical_bin_id ?? input.bin_id);
  let physicalBinId = null;
  if (rawBin) {
    if (!/^\d+$/.test(rawBin) || Number(rawBin) <= 0) {
      return { ok: false, message: '实际库位格式不正确' };
    }
    physicalBinId = Number(rawBin);
  }
  return {
    ok: true,
    data: {
      actual_quantity: Number(rawQuantity),
      quality_status: qualityStatus,
      quality_reason: reason,
      quality_source: 'MANUAL',
      tag_suffix: suffix,
      physical_bin_id: physicalBinId,
      note,
    },
  };
}

function recognitionText(scan = {}) {
  const fields = scan.recognition_fields || {};
  const parts = [];
  Object.keys(RECOGNITION_FIELD_LABELS).forEach((key) => {
    const value = key === 'label_quantity'
      ? formatQuantity(fields[key], '')
      : text(fields[key]);
    if (value) parts.push(`${RECOGNITION_FIELD_LABELS[key]} ${value}`);
  });
  if (parts.length) return parts.join(' · ');
  if (scan.recognition_error?.message) {
    return `识别失败：${text(scan.recognition_error.message)}`;
  }
  const status = RECOGNITION_STATUS_LABELS[scan.recognition_status];
  return status ? `OCR ${status}` : '';
}

function scanView(scan = {}) {
  const suffix = text(scan.tag_suffix);
  const qualityStatus = text(scan.quality_status).toUpperCase();
  const qualitySource = text(scan.quality_source);
  const status = text(scan.status).toUpperCase() || 'SCANNED';
  return {
    ...scan,
    suffix_text: suffix || '待补后缀',
    suffix_pending: !suffix,
    actual_quantity_text: formatQuantity(scan.actual_quantity),
    quality_label: QUALITY_LABELS[qualityStatus] || qualityStatus || '—',
    quality_class: qualityStatus === 'UNQUALIFIED' ? 'chip-danger' : 'chip-success',
    quality_source_text: qualitySource === 'MANUAL' ? '人工 MANUAL' : (qualitySource || '—'),
    ocr_text: recognitionText(scan),
    location_text: text(scan.physical_location_path) || '未指定库位',
    scanned_at_text: formatBeijing(scan.scanned_at),
    operator_text: text(scan.scanned_by) || '—',
    is_void: status === 'VOID',
    status_label: SCAN_STATUS_LABELS[status] || status,
  };
}

module.exports = {
  EDIT_ROLES,
  QUALITY_LABELS,
  QUALITY_STATUSES,
  RECOGNITION_FIELD_LABELS,
  RECOGNITION_STATUS_LABELS,
  SCAN_ROLES,
  SCAN_STATUS_LABELS,
  SOURCE_LABELS,
  STATUS_LABELS,
  batchTitle,
  batchView,
  decorateManifest,
  decorateManifestPayload,
  decorateTicketFeatures,
  findOpenBatch,
  manifestFeature,
  normalizeScanSuffix,
  recognitionText,
  scanView,
  ticketFeature,
  ticketLineMap,
  validateScanForm,
};

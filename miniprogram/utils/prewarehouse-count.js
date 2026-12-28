const { formatBeijing } = require('./time');
const { formatQuantity } = require('./quantity');

const COUNT_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER'];
const DRAWING_COUNTING_BASE = '/shipyard/prewarehouse/drawing-counting';
const DELIVERY_NOTES_PATH = `${DRAWING_COUNTING_BASE}/delivery-notes`;
const SESSIONS_PATH = `${DRAWING_COUNTING_BASE}/sessions`;
const QUANTITY_MAX_TEXT = '99999999999999.9999';
const QUANTITY_MAX_INTEGER = '99999999999999';
const QUANTITY_PATTERN = /^\+?(?:\d+(?:\.\d{0,4})?|\.\d{1,4})$/;
const TARGET_KINDS = ['PALLET', 'DRAWING', 'MANUAL'];
const STATUS_LABELS = {
  NOT_STARTED: '未开始',
  OPEN: '登记中',
  CLOSED: '已清点完毕',
};
const RECOGNITION_LABELS = {
  OK: '已识别候选，请核对',
  UNREADABLE: '未识别清楚，可手工输入托盘号或图号',
  FAILED: '识别暂不可用，可手工输入托盘号或图号',
};
const ENTRY_MODE_LABELS = {
  PALLET: '托盘整托',
  DRAWING: '图号登记',
  MANUAL: '无图号/无托盘物资',
};
const TARGET_KIND_LABELS = {
  PALLET: '托盘',
  DRAWING: '无候选托盘图号',
  MANUAL: '无图号/无托盘物资',
};
const UNEXPECTED_KIND_OPTIONS = [
  { value: 'PALLET', label: '托盘' },
  { value: 'DRAWING', label: '图号' },
  { value: 'MANUAL', label: '无图号/无托盘物资' },
];
const UNEXPECTED_FIELD_LIMITS = {
  ship_no: 255,
  pallet_no: 128,
  drawing_no: 255,
  item_name: 500,
  material_spec: 500,
  actual_storage_location: 255,
};
const UNEXPECTED_CONFLICT_MESSAGES = {
  USE_NORMAL_REGISTRATION: '该桶在当前送货单已有预期，请走正常候选登记，不能从计划外入口登记',
  UNEXPECTED_RECEIPT_ALREADY_EXISTS: '该计划外桶已经登记实收，不能覆盖',
  CLOSED: '该送货单已标记清点完毕，只能查看不能继续登记',
};
const DIAGNOSTIC_MESSAGES = {
  INVALID_REGISTRATION_BODY: '登记内容格式不正确',
  INVALID_ENTRY_MODE: '登记模式不正确',
  INVALID_SHIP_NO: '船号不符合要求',
  WRONG_KIND_FIELD: '登记对象身份字段不匹配',
  INVALID_PALLET_NO: '托盘号不符合要求',
  INVALID_DRAWING_NO: '图号不符合要求',
  INVALID_ITEM_NAME: '物资名称不符合要求',
  INVALID_REPORTED_QUANTITY: '本次实收总数 N 须为不超过上限的非负数，最多 4 位小数',
  INVALID_ALLOCATIONS: '请至少选择一个未登记规格桶',
  INVALID_ALLOCATION: '规格桶分配内容格式不正确',
  INVALID_TARGET_KIND: '规格桶对象类型不正确',
  ALLOCATION_KIND_MISMATCH: '规格桶对象类型与登记模式不匹配',
  PALLET_SELECTION_MISMATCH: '托盘登记只能落当前选中的托盘',
  INVALID_MATERIAL_SPEC: '物资规格不符合要求',
  INVALID_ACTUAL_QUANTITY: '实收数量须为不超过上限的非负数，最多 4 位小数',
  INVALID_ACTUAL_STORAGE_LOCATION: '实际库位不能为空，最多 255 个字符',
  INVALID_LABEL_PHOTO_IDS: '照片信息格式不正确',
  INVALID_LABEL_PHOTO_ID: '存在无效的照片信息',
  DUPLICATE_LABEL_PHOTO_ID: '同一张照片不能重复提交',
  DUPLICATE_BUCKET: '同一个对象×规格桶不能在本次登记中重复出现',
  REPORTED_QUANTITY_MISMATCH: '各桶实收数量合计必须等于本次实收总数 N',
  LABEL_PHOTO_NOT_USABLE: '有照片不属于当前会话或已失效，请重新拍摄上传',
  LABEL_PHOTO_ALREADY_BOUND: '有照片已经绑定到其他登记，请重新拍摄上传',
  NOT_A_CANDIDATE: '所选规格桶不属于当前允许的候选对象',
  UNKNOWN_FIELD: '登记内容包含多余字段',
};

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function quantityText(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  const normalized = typeof raw.normalize === 'function'
    ? raw.normalize('NFKC')
    : raw;
  return normalized.trim();
}

function countNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function ocrText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function textList(value) {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter(Boolean);
}

function hasWarehouseId(value) {
  const warehouseId = text(value);
  return Boolean(warehouseId) && warehouseId !== '0';
}

function hasPrewarehouseCountAccess(session) {
  const user = session?.user;
  return hasWarehouseId(session?.warehouseId)
    && Boolean(user)
    && COUNT_ROLES.includes(user.role)
    && Array.isArray(user.allowed_pages)
    && user.allowed_pages.includes('inbound');
}

function needsPrewarehouseCountPermission(session) {
  return Boolean(session)
    && hasWarehouseId(session.warehouseId)
    && Boolean(session.user)
    && !Array.isArray(session.user.allowed_pages);
}

function prewarehouseCountAccessError(session) {
  if (!hasWarehouseId(session?.warehouseId)) return '请先选择仓库';
  if (!hasPrewarehouseCountAccess(session)) return '当前账号没有该作业权限';
  return '';
}

function buildDeliveryNotesPath(warehouseId) {
  return `${DELIVERY_NOTES_PATH}?warehouse_id=${encodeURIComponent(text(warehouseId))}`;
}

function buildCreateSessionPath() {
  return SESSIONS_PATH;
}

function buildSessionPath(sessionId) {
  return `${SESSIONS_PATH}/${encodeURIComponent(text(sessionId))}`;
}

function buildLabelPhotoPath(sessionId) {
  return `${buildSessionPath(sessionId)}/label-photos`;
}

function buildRegistrationPath(sessionId) {
  return `${buildSessionPath(sessionId)}/registrations`;
}

function buildUnexpectedReceiptsPath(sessionId) {
  return `${buildSessionPath(sessionId)}/unexpected-receipts`;
}

function buildCloseSessionPath(sessionId) {
  return `${buildSessionPath(sessionId)}/close`;
}

function statusClass(status) {
  if (status === 'OPEN') return 'status-open';
  if (status === 'CLOSED') return 'status-closed';
  return 'status-not-started';
}

function decorateDeliveryNote(note) {
  const raw = note || {};
  const status = text(raw.status) || 'NOT_STARTED';
  const ships = textList(raw.ship_nos);
  const total = countNumber(raw.bucket_total);
  const registered = countNumber(raw.bucket_registered);
  return {
    ...raw,
    status,
    status_label: STATUS_LABELS[status] || status,
    status_class: statusClass(status),
    ship_nos_text: ships.length ? ships.join('、') : '—',
    bucket_total: total,
    bucket_registered: registered,
    bucket_unregistered: raw.bucket_unregistered === null
      || raw.bucket_unregistered === undefined
      ? Math.max(0, total - registered)
      : countNumber(raw.bucket_unregistered),
    line_total: countNumber(raw.line_total),
    opened_by_text: text(raw.opened_by) || '—',
    opened_at_text: formatBeijing(raw.opened_at) || '—',
    closed_by_text: text(raw.closed_by) || '—',
    closed_at_text: formatBeijing(raw.closed_at) || '—',
  };
}

function decorateSession(session) {
  const base = decorateDeliveryNote(session);
  return {
    ...base,
    is_open: base.status === 'OPEN',
    is_closed: base.status === 'CLOSED',
  };
}

function closeConfirmText(session) {
  const current = session || {};
  return '已登记数据已经实时在库；标记清点完毕只锁本单并作为齐套结算依据，'
    + '之后不能再上传照片或登记，也不能重开。'
    + `当前未登记对象规格桶 ${countNumber(current.bucket_unregistered)} 个。`
    + '确认标记清点完毕吗？';
}

function decorateAllocation(allocation) {
  const raw = allocation || {};
  const kind = text(raw.target_kind);
  const palletNo = text(raw.pallet_no);
  const drawingNo = text(raw.drawing_no);
  const itemName = text(raw.item_name);
  let objectText = '—';
  if (kind === 'PALLET') objectText = `托盘 ${palletNo || '—'}`;
  else if (kind === 'DRAWING') objectText = `无托盘图号 ${drawingNo || '—'}`;
  else if (kind === 'MANUAL') objectText = `物资 ${itemName || '—'}`;
  return {
    ...raw,
    receipt_id: text(raw.receipt_id),
    target_kind: kind,
    target_kind_label: TARGET_KIND_LABELS[kind] || kind || '—',
    object_text: objectText,
    material_spec_text: text(raw.material_spec) || '未填规格',
    actual_quantity_text: formatQuantity(raw.actual_quantity),
    actual_storage_location_text: text(raw.actual_storage_location) || '—',
  };
}

function decorateRegistration(registration) {
  const raw = registration || {};
  const mode = text(raw.entry_mode);
  const photos = (Array.isArray(raw.label_photos) ? raw.label_photos : []).map((photo) => ({
    ...photo,
    photo_id: text(photo?.photo_id),
    file_name: text(photo?.file_name) || '吊牌照片',
  }));
  let selectionText = '—';
  if (mode === 'PALLET') selectionText = `托盘号 ${text(raw.pallet_no) || '—'}`;
  else if (mode === 'DRAWING') selectionText = `图号 ${text(raw.drawing_no) || '—'}`;
  else if (mode === 'MANUAL') selectionText = `物资名称 ${text(raw.item_name) || '—'}`;
  const allocations = (Array.isArray(raw.allocations) ? raw.allocations : [])
    .map(decorateAllocation);
  return {
    ...raw,
    event_id: text(raw.event_id),
    entry_mode: mode,
    entry_mode_label: ENTRY_MODE_LABELS[mode] || mode || '—',
    selection_text: selectionText,
    ship_no_text: text(raw.ship_no) || '—',
    reported_quantity_text: formatQuantity(raw.reported_quantity),
    recorded_by_text: text(raw.recorded_by) || '—',
    recorded_at_text: formatBeijing(raw.recorded_at) || '—',
    allocations,
    allocation_count: allocations.length,
    allocation_summary_text: allocations.length ? `${allocations.length} 个规格桶` : '0 个规格桶',
    label_photos: photos,
    photo_count: photos.length,
    photo_summary_text: photos.length ? `${photos.length} 张` : '0 张',
  };
}

function decorateUnexpectedReceipt(receipt) {
  const raw = receipt || {};
  const kind = text(raw.target_kind);
  let objectText = '—';
  if (kind === 'PALLET') objectText = `托盘 ${text(raw.pallet_no) || '—'}`;
  else if (kind === 'DRAWING') objectText = `无托盘图号 ${text(raw.drawing_no) || '—'}`;
  else if (kind === 'MANUAL') objectText = `物资 ${text(raw.item_name) || '—'}`;
  return {
    ...raw,
    receipt_id: text(raw.receipt_id),
    event_id: text(raw.event_id),
    target_kind: kind,
    target_kind_label: TARGET_KIND_LABELS[kind] || kind || '—',
    object_text: objectText,
    ship_no_text: text(raw.ship_no) || '—',
    material_spec_text: text(raw.material_spec) || '未填规格',
    actual_quantity_text: formatQuantity(raw.actual_quantity),
    actual_storage_location_text: text(raw.actual_storage_location) || '—',
    recorded_by_text: text(raw.recorded_by) || '—',
    recorded_at_text: formatBeijing(raw.recorded_at) || '—',
  };
}

function decorateBucket(bucket, target, index) {
  const raw = bucket || {};
  const itemNames = textList(raw.item_names);
  const drawingNos = textList(raw.drawing_nos);
  const materialSpec = raw.material_spec === null || raw.material_spec === undefined
    ? null
    : String(raw.material_spec);
  const registered = raw.registered === true;
  return {
    ...raw,
    key: `${target.key}#${index}`,
    target_key: target.key,
    material_spec: materialSpec,
    material_spec_text: text(materialSpec) || '未填规格',
    listed_quantity: raw.listed_quantity,
    listed_quantity_text: formatQuantity(raw.listed_quantity),
    item_names: itemNames,
    item_names_text: itemNames.length ? itemNames.join('、') : '—',
    drawing_nos: drawingNos,
    drawing_nos_text: drawingNos.length ? drawingNos.join('、') : '—',
    registered,
    registered_quantity: registered ? raw.registered_quantity : null,
    registered_quantity_text: registered
      ? formatQuantity(raw.registered_quantity)
      : '',
  };
}

function decorateTarget(target) {
  const raw = target || {};
  const kind = text(raw.target_kind);
  const ship = text(raw.ship_no);
  const palletNo = kind === 'PALLET' ? text(raw.pallet_no) : '';
  const drawingNo = kind === 'DRAWING' ? text(raw.drawing_no) : '';
  const itemName = kind === 'MANUAL' ? text(raw.item_name) : '';
  const objectKey = palletNo || drawingNo || itemName;
  const key = encodeURIComponent(JSON.stringify([kind, ship, objectKey]));
  const partial = {
    ...raw,
    key,
    target_kind: kind,
    ship_no: ship,
    pallet_no: palletNo || null,
    drawing_no: drawingNo || null,
    item_name: itemName || null,
    selection_key: objectKey,
    ship_no_text: ship || '—',
    target_kind_label: TARGET_KIND_LABELS[kind] || kind || '—',
    title_text: kind === 'PALLET'
      ? `托盘号 ${palletNo || '—'}`
      : (kind === 'DRAWING'
        ? `图号 ${drawingNo || '—'}`
        : `物资 ${itemName || '—'}`),
    target_label_text: kind === 'PALLET'
      ? `托盘 ${palletNo || '—'}`
      : (kind === 'DRAWING'
        ? `无托盘图号 ${drawingNo || '—'}`
        : `物资 ${itemName || '—'}`),
  };
  const buckets = (Array.isArray(raw.buckets) ? raw.buckets : [])
    .map((bucket, index) => decorateBucket(bucket, partial, index));
  const registeredCount = buckets.filter((bucket) => bucket.registered).length;
  const unregisteredCount = buckets.length - registeredCount;
  const drawingNos = [];
  const itemNames = [];
  for (const bucket of buckets) {
    for (const drawingNoValue of bucket.drawing_nos) {
      if (!drawingNos.includes(drawingNoValue)) drawingNos.push(drawingNoValue);
    }
    for (const itemNameValue of bucket.item_names) {
      if (!itemNames.includes(itemNameValue)) itemNames.push(itemNameValue);
    }
  }
  return {
    ...partial,
    buckets,
    bucket_total: buckets.length,
    bucket_registered: registeredCount,
    bucket_unregistered: unregisteredCount,
    all_registered: buckets.length > 0 && unregisteredCount === 0,
    full_quantity_text: formatQuantity(raw.full_quantity),
    drawing_nos: drawingNos,
    drawing_nos_text: drawingNos.length ? drawingNos.join('、') : '—',
    item_names: itemNames,
    item_names_text: itemNames.length ? itemNames.join('、') : '—',
    summary_text: `规格桶 ${registeredCount}/${buckets.length} 已登记 · 清单合计 ${formatQuantity(raw.full_quantity)}`,
  };
}

function decorateSessionPayload(payload) {
  const source = payload || {};
  const targets = (Array.isArray(source.targets) ? source.targets : [])
    .filter((target) => TARGET_KINDS.includes(text(target?.target_kind)))
    .map(decorateTarget);
  const registrations = (Array.isArray(source.registrations) ? source.registrations : [])
    .map(decorateRegistration);
  const unexpectedReceipts = (
    Array.isArray(source.unexpected_receipts) ? source.unexpected_receipts : []
  ).map(decorateUnexpectedReceipt);
  return {
    session: decorateSession(source.session || {}),
    targets,
    manualTargets: targets.filter((target) => target.target_kind === 'MANUAL'),
    registrations,
    unexpectedReceipts,
  };
}

function decorateLabelPhotoUpload(payload) {
  const source = payload || {};
  const photo = source.photo || {};
  const recognition = source.recognition && typeof source.recognition === 'object'
    ? source.recognition
    : {};
  const rawFields = recognition.fields && typeof recognition.fields === 'object'
    ? recognition.fields
    : {};
  const fields = {
    drawing_no: ocrText(rawFields.drawing_no),
    ship_no: ocrText(rawFields.ship_no),
    pallet_no: ocrText(rawFields.pallet_no),
    pallet_description: ocrText(rawFields.pallet_description),
    label_quantity: ocrText(rawFields.label_quantity),
  };
  const rawStatus = text(recognition.status).toUpperCase();
  const status = rawStatus || 'UNKNOWN';
  const quantityPrefill = isValidActualQuantity(fields.label_quantity)
    ? normalizeQuantity(fields.label_quantity)
    : '';
  return {
    photo_id: text(photo.photo_id),
    file_name: text(photo.file_name) || '吊牌照片',
    content_type: text(photo.content_type),
    created_at_text: formatBeijing(photo.created_at) || '—',
    recognition_status: status,
    recognition_label: RECOGNITION_LABELS[status] || '照片已上传，请核对识别候选',
    fields,
    pallet_no_candidate: fields.pallet_no,
    drawing_no_candidate: fields.drawing_no,
    quantity_prefill: quantityPrefill,
  };
}

function normalizeQuantity(value) {
  return quantityText(value).replace(/^\+/, '');
}

function isValidActualQuantity(value) {
  const raw = quantityText(value);
  if (!QUANTITY_PATTERN.test(raw)) return false;
  const unsigned = raw.replace(/^\+/, '');
  const parts = unsigned.split('.');
  const integerPart = (parts[0] || '0').replace(/^0+(?=\d)/, '') || '0';
  if (integerPart.length > QUANTITY_MAX_INTEGER.length) return false;
  if (integerPart.length === QUANTITY_MAX_INTEGER.length
    && integerPart > QUANTITY_MAX_INTEGER) return false;
  return true;
}

function normalizeUnsignedInteger(value) {
  return String(value || '0').replace(/^0+(?=\d)/, '') || '0';
}

function compareUnsignedIntegers(left, right) {
  const a = normalizeUnsignedInteger(left);
  const b = normalizeUnsignedInteger(right);
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function addUnsignedIntegers(left, right) {
  let a = normalizeUnsignedInteger(left);
  let b = normalizeUnsignedInteger(right);
  let carry = 0;
  let result = '';
  while (a.length || b.length || carry) {
    const digitA = a.length ? Number(a[a.length - 1]) : 0;
    const digitB = b.length ? Number(b[b.length - 1]) : 0;
    const total = digitA + digitB + carry;
    result = String(total % 10) + result;
    carry = Math.floor(total / 10);
    a = a.slice(0, -1);
    b = b.slice(0, -1);
  }
  return normalizeUnsignedInteger(result);
}

// Quantities are compared as 4-decimal fixed-point integers represented by
// decimal strings. This keeps the 14+4 digit boundary exact without relying
// on IEEE-754 floating point (or BigInt support in older mini-program engines).
function quantityToUnits(value) {
  if (!isValidActualQuantity(value)) return null;
  const unsigned = quantityText(value).replace(/^\+/, '');
  const [whole, fraction = ''] = unsigned.split('.');
  const integerPart = normalizeUnsignedInteger(whole || '0');
  const fractionPart = `${fraction}0000`.slice(0, 4);
  return normalizeUnsignedInteger(`${integerPart}${fractionPart}`);
}

function unitsToQuantityText(units) {
  const padded = normalizeUnsignedInteger(units).padStart(5, '0');
  const whole = normalizeUnsignedInteger(padded.slice(0, -4));
  const fraction = padded.slice(-4).replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole;
}

function sumQuantityUnits(values) {
  let total = '0';
  for (const value of values) {
    const units = quantityToUnits(value);
    if (units === null) return null;
    total = addUnsignedIntegers(total, units);
  }
  return total;
}

function isFullListedQuantity(reportedQuantity, buckets) {
  const reportedUnits = quantityToUnits(reportedQuantity);
  if (reportedUnits === null) return false;
  const rows = Array.isArray(buckets) ? buckets : [];
  const listedValues = rows
    .filter((row) => !row?.registered)
    .map((row) => row?.listed_quantity);
  if (!listedValues.length) return false;
  const listedUnits = sumQuantityUnits(listedValues);
  return listedUnits !== null
    && compareUnsignedIntegers(listedUnits, reportedUnits) === 0;
}

function unregisteredListedTotalText(buckets) {
  const rows = Array.isArray(buckets) ? buckets : [];
  const listedValues = rows
    .filter((row) => !row?.registered)
    .map((row) => row?.listed_quantity);
  if (!listedValues.length) return '0';
  const listedUnits = sumQuantityUnits(listedValues);
  return listedUnits === null ? '—' : unitsToQuantityText(listedUnits);
}

function validateRegistrationForm(form) {
  const input = form || {};
  const errors = [];
  const rows = Array.isArray(input.buckets) ? input.buckets : [];
  const rawReported = quantityText(input.reportedQuantity);
  let reportedUnits = null;
  if (!rawReported) {
    errors.push({ field: 'reported_quantity', message: '请填写本次实收总数 N' });
  } else if (!isValidActualQuantity(rawReported)) {
    errors.push({
      field: 'reported_quantity',
      message: `本次实收总数 N 须为不超过 ${QUANTITY_MAX_TEXT} 的非负数，最多 4 位小数`,
    });
  } else {
    reportedUnits = quantityToUnits(rawReported);
  }

  let selectedCount = 0;
  let allSelectedQuantitiesValid = true;
  let selectedUnitsTotal = '0';
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.registered) {
      if (row.selected) {
        errors.push({
          field: 'allocations',
          key: row.key,
          message: '已登记桶只读，不能勾选或计入本次登记',
        });
      }
      continue;
    }
    if (!row.selected) continue;
    selectedCount += 1;
    const rawQuantity = quantityText(row.actualQuantity);
    if (!rawQuantity) {
      allSelectedQuantitiesValid = false;
      errors.push({
        field: 'bucket_quantity',
        key: row.key,
        message: '请填写该桶实收数量',
      });
    } else if (!isValidActualQuantity(rawQuantity)) {
      allSelectedQuantitiesValid = false;
      errors.push({
        field: 'bucket_quantity',
        key: row.key,
        message: `实收数量须为不超过 ${QUANTITY_MAX_TEXT} 的非负数，最多 4 位小数`,
      });
    } else {
      const units = quantityToUnits(rawQuantity);
      selectedUnitsTotal = addUnsignedIntegers(selectedUnitsTotal, units);
    }
    const location = text(row.actualLocation);
    if (!location) {
      errors.push({
        field: 'bucket_location',
        key: row.key,
        message: '请填写该桶实际库位',
      });
    } else if (Array.from(location).length > 255) {
      errors.push({
        field: 'bucket_location',
        key: row.key,
        message: '实际库位最多 255 个字符',
      });
    }
  }

  if (selectedCount === 0) {
    errors.push({ field: 'allocations', message: '请至少勾选一个未登记规格桶' });
  }
  if (reportedUnits !== null
    && selectedCount > 0
    && allSelectedQuantitiesValid
    && compareUnsignedIntegers(selectedUnitsTotal, reportedUnits) !== 0) {
    errors.push({
      field: 'reported_quantity',
      message: '各桶实收数量合计必须等于本次实收总数 N',
    });
  }

  const photoIds = Array.isArray(input.labelPhotoIds)
    ? input.labelPhotoIds.map(text).filter(Boolean)
    : [];
  if (!photoIds.length) {
    errors.push({
      field: 'label_photo_ids',
      message: '请至少上传一张本单整张吊牌照片',
    });
  }
  return { ok: errors.length === 0, errors };
}

function buildRegistrationPayload(scope, form) {
  const source = scope || {};
  const input = form || {};
  const entryMode = text(source.entry_mode).toUpperCase();
  const photoIds = Array.from(new Set(
    (Array.isArray(input.labelPhotoIds) ? input.labelPhotoIds : [])
      .map(text)
      .filter(Boolean),
  ));
  const payload = {
    entry_mode: entryMode,
    ship_no: text(source.ship_no),
  };
  if (entryMode === 'PALLET') {
    payload.pallet_no = text(source.selection_key);
  } else if (entryMode === 'DRAWING') {
    payload.drawing_no = text(source.selection_key);
  } else if (entryMode === 'MANUAL') {
    payload.item_name = text(source.selection_key);
  }
  const rows = Array.isArray(input.buckets) ? input.buckets : [];
  payload.reported_quantity = normalizeQuantity(input.reportedQuantity);
  payload.allocations = rows
    .filter((row) => row && row.selected === true && !row.registered)
    .map((row) => {
      const allocation = {
        target_kind: text(row.target_kind),
      };
      if (allocation.target_kind === 'PALLET' && entryMode !== 'PALLET') {
        allocation.pallet_no = text(row.pallet_no);
      }
      allocation.material_spec = row.material_spec === null
        || row.material_spec === undefined
        ? null
        : String(row.material_spec);
      allocation.actual_quantity = normalizeQuantity(row.actualQuantity);
      allocation.actual_storage_location = text(row.actualLocation);
      return allocation;
    });
  payload.label_photo_ids = photoIds;
  return payload;
}

function unexpectedFieldError(value, field, required = true) {
  const raw = text(value);
  const label = {
    ship_no: '船号',
    pallet_no: '托盘号',
    drawing_no: '图号',
    item_name: '品名',
    material_spec: '规格',
    actual_storage_location: '实际库位',
  }[field];
  if (required && !raw) return `请填写${label}`;
  if (!raw) return '';
  if (raw.includes('\u0000')) return `${label}不能包含空字符`;
  const max = UNEXPECTED_FIELD_LIMITS[field];
  if (max && Array.from(raw).length > max) return `${label}最多 ${max} 个字符`;
  if ((field === 'pallet_no' || field === 'drawing_no' || field === 'item_name')
    && !validLookupValue(raw)) {
    return `${label}不能是 / 或 ／`;
  }
  return '';
}

function validateUnexpectedReceiptForm(form) {
  const input = form || {};
  const errors = [];
  const kind = text(input.target_kind);
  if (!TARGET_KINDS.includes(kind)) {
    errors.push({ field: 'target_kind', message: '请选择有效的计划外到货类型' });
  }
  const pushError = (field, message) => {
    if (message) errors.push({ field, message });
  };
  pushError('ship_no', unexpectedFieldError(input.ship_no, 'ship_no'));

  let keyField = '';
  if (kind === 'PALLET') keyField = 'pallet_no';
  else if (kind === 'DRAWING') keyField = 'drawing_no';
  else if (kind === 'MANUAL') keyField = 'item_name';
  if (keyField) pushError(keyField, unexpectedFieldError(input[keyField], keyField));

  if (text(input.material_spec) || input.material_spec !== undefined) {
    pushError(
      'material_spec',
      unexpectedFieldError(input.material_spec, 'material_spec', false),
    );
  }

  const rawQuantity = quantityText(input.actual_quantity);
  if (!rawQuantity) {
    pushError('actual_quantity', '请填写实收数量');
  } else if (!isValidActualQuantity(rawQuantity) || quantityToUnits(rawQuantity) === '0') {
    pushError(
      'actual_quantity',
      `实收数量须大于 0，最多 4 位小数，且不超过 ${QUANTITY_MAX_TEXT}`,
    );
  }
  pushError(
    'actual_storage_location',
    unexpectedFieldError(input.actual_storage_location, 'actual_storage_location'),
  );

  const rawPhotoIds = input.label_photo_ids;
  if (rawPhotoIds !== undefined && rawPhotoIds !== null && !Array.isArray(rawPhotoIds)) {
    pushError('label_photo_ids', '照片信息格式不正确');
  } else {
    const photoIds = Array.isArray(rawPhotoIds) ? rawPhotoIds : [];
    const seen = new Set();
    let formatInvalid = false;
    let duplicate = false;
    for (const rawPhotoId of photoIds) {
      if (typeof rawPhotoId !== 'string' || !rawPhotoId.trim()) {
        formatInvalid = true;
        break;
      }
      const photoId = rawPhotoId.trim();
      if (seen.has(photoId)) duplicate = true;
      seen.add(photoId);
    }
    if (formatInvalid) pushError('label_photo_ids', '照片信息格式不正确');
    else if (duplicate) pushError('label_photo_ids', '同一张照片不能重复提交');
  }
  return { ok: errors.length === 0, errors };
}

function buildUnexpectedReceiptPayload(form) {
  const input = form || {};
  const kind = text(input.target_kind);
  const payload = {
    target_kind: kind,
    ship_no: text(input.ship_no),
  };
  if (kind === 'PALLET') payload.pallet_no = text(input.pallet_no);
  else if (kind === 'DRAWING') payload.drawing_no = text(input.drawing_no);
  else if (kind === 'MANUAL') payload.item_name = text(input.item_name);
  const materialSpec = text(input.material_spec);
  if (materialSpec) payload.material_spec = materialSpec;
  payload.actual_quantity = normalizeQuantity(input.actual_quantity);
  payload.actual_storage_location = text(input.actual_storage_location);
  payload.label_photo_ids = Array.from(new Set(
    (Array.isArray(input.label_photo_ids) ? input.label_photo_ids : [])
      .map(text)
      .filter(Boolean),
  ));
  return payload;
}

function validLookupValue(value) {
  const candidate = text(value);
  return Boolean(candidate) && candidate !== '/' && candidate !== '／';
}

function emptyResolution(query = '') {
  return { kind: '', candidates: [], query: text(query), drawing_no: '' };
}

function resolvePalletLookup(targets, rawQuery) {
  const query = text(rawQuery);
  if (!validLookupValue(query)) return emptyResolution(query);
  const candidates = (Array.isArray(targets) ? targets : []).filter((target) => (
    text(target?.target_kind) === 'PALLET'
    && text(target?.pallet_no) === query
  ));
  if (!candidates.length) return emptyResolution(query);
  return { kind: 'PALLET_DIRECT', candidates, query, drawing_no: '' };
}

function resolveDrawingLookup(targets, rawQuery) {
  const query = text(rawQuery);
  if (!validLookupValue(query)) return emptyResolution(query);
  const source = Array.isArray(targets) ? targets : [];
  const palletCandidates = source.filter((target) => (
    text(target?.target_kind) === 'PALLET'
    && (Array.isArray(target?.buckets) ? target.buckets : []).some((bucket) => (
      (Array.isArray(bucket?.drawing_nos) ? bucket.drawing_nos : [])
        .some((drawingNo) => text(drawingNo) === query)
    ))
  ));
  if (palletCandidates.length) {
    return {
      kind: 'PALLET_BY_DRAWING',
      candidates: palletCandidates,
      query,
      drawing_no: query,
    };
  }
  const drawingTargets = source.filter((target) => (
    text(target?.target_kind) === 'DRAWING'
    && text(target?.drawing_no) === query
  ));
  if (drawingTargets.length) {
    return {
      kind: 'DRAWING_TARGET',
      candidates: drawingTargets,
      query,
      drawing_no: query,
    };
  }
  return emptyResolution(query);
}

// Manual input may be a pallet number or a drawing number. A valid pallet
// number always wins. Drawing lookup tries candidate pallets before the
// no-pallet DRAWING fallback, matching the backend candidate rule.
function resolveTargetCandidates(targets, rawQuery) {
  const query = text(rawQuery);
  if (!validLookupValue(query)) return emptyResolution(query);
  const pallet = resolvePalletLookup(targets, query);
  if (pallet.candidates.length) return pallet;
  return resolveDrawingLookup(targets, query);
}

function resolutionHint(resolution) {
  const source = resolution || {};
  const count = Array.isArray(source.candidates) ? source.candidates.length : 0;
  if (!count) return '';
  if (source.kind === 'PALLET_BY_DRAWING') {
    return `图号“${source.query}”命中 ${count} 个候选托盘，请点选；将打开同船该图号的候选托盘集合，不会直接登记。`;
  }
  if (source.kind === 'PALLET_DIRECT') {
    return `当前单有 ${count} 个同托盘号对象，请点选对应船号。`;
  }
  if (source.kind === 'DRAWING_TARGET') {
    return `当前单有 ${count} 个同图号对象，请点选对应船号。`;
  }
  return '';
}

function makeDraftBucket(row) {
  return {
    ...row,
    selected: false,
    actualQuantity: '',
    actualLocation: '',
    quantityError: '',
    locationError: '',
  };
}

// Builds the editable view for one of four explicit selections:
// PALLET direct, DRAWING with candidate pallets, DRAWING without pallets,
// or MANUAL. Candidate pallets are grouped by the selected ship so a single
// DRAWING submission can carry real pallet_no values across that set.
function buildSelectionScope(targets, selector) {
  const source = Array.isArray(targets) ? targets : [];
  const choice = selector || {};
  const entryMode = text(choice.entry_mode).toUpperCase();
  const targetKind = text(choice.target_kind).toUpperCase();
  const ship = text(choice.ship_no);
  const selectionKey = text(choice.selection_key);
  if (!['PALLET', 'DRAWING', 'MANUAL'].includes(entryMode)
    || !ship || !selectionKey) return null;

  let selectedTargets = [];
  let resolvedKind = targetKind;
  if (entryMode === 'PALLET') {
    if (targetKind !== 'PALLET') return null;
    selectedTargets = source.filter((target) => (
      target.target_kind === 'PALLET'
      && text(target.ship_no) === ship
      && text(target.pallet_no) === selectionKey
    ));
  } else if (entryMode === 'DRAWING' && targetKind === 'PALLET') {
    selectedTargets = source.filter((target) => (
      target.target_kind === 'PALLET'
      && text(target.ship_no) === ship
      && (Array.isArray(target.buckets) ? target.buckets : []).some((bucket) => (
        (Array.isArray(bucket.drawing_nos) ? bucket.drawing_nos : [])
          .some((drawingNo) => text(drawingNo) === selectionKey)
      ))
    ));
  } else if (entryMode === 'DRAWING' && targetKind === 'DRAWING') {
    selectedTargets = source.filter((target) => (
      target.target_kind === 'DRAWING'
      && text(target.ship_no) === ship
      && text(target.drawing_no) === selectionKey
    ));
  } else if (entryMode === 'MANUAL' && targetKind === 'MANUAL') {
    selectedTargets = source.filter((target) => (
      target.target_kind === 'MANUAL'
      && text(target.ship_no) === ship
      && text(target.item_name) === selectionKey
    ));
  } else {
    return null;
  }
  if (!selectedTargets.length) return null;

  const bucketRows = [];
  for (const target of selectedTargets) {
    for (const bucket of target.buckets) {
      bucketRows.push(makeDraftBucket({
        ...bucket,
        target_kind: target.target_kind,
        pallet_no: target.pallet_no || '',
        drawing_no: target.drawing_no || '',
        item_name: target.item_name || '',
        ship_no: target.ship_no,
        target_title_text: target.title_text,
        target_label_text: target.target_label_text,
      }));
    }
  }
  const registeredCount = bucketRows.filter((row) => row.registered).length;
  const editableRows = bucketRows.filter((row) => !row.registered);
  const palletNos = selectedTargets
    .filter((target) => target.target_kind === 'PALLET')
    .map((target) => text(target.pallet_no))
    .filter(Boolean);
  const uniquePalletNos = Array.from(new Set(palletNos));

  let titleText = '';
  let kindLabel = '';
  let metaText = '';
  let noticeText = '';
  if (entryMode === 'PALLET') {
    titleText = `托盘 ${selectionKey}`;
    kindLabel = '托盘整托';
    metaText = `仅可登记该托盘的规格桶 · 共 ${bucketRows.length} 个规格桶`;
    noticeText = '只落当前托盘；已登记桶只读，不勾选、不计入本次 N。';
  } else if (entryMode === 'DRAWING' && targetKind === 'PALLET') {
    titleText = `图号 ${selectionKey} · 候选托盘`;
    kindLabel = '图号候选托盘';
    metaText = `候选托盘 ${uniquePalletNos.join('、') || '—'} · 共 ${bucketRows.length} 个规格桶`;
    noticeText = '只可登记本船该图号命中的候选托盘整托规格桶；每条分配携带真实托盘号。';
  } else if (entryMode === 'DRAWING') {
    titleText = `图号 ${selectionKey}`;
    kindLabel = '无候选托盘图号';
    metaText = `本船该图号无候选托盘 · 共 ${bucketRows.length} 个无托盘规格桶`;
    noticeText = '无候选托盘时才落无托盘图号；已登记桶只读。';
  } else {
    titleText = `物资 ${selectionKey}`;
    kindLabel = '无图号/无托盘物资';
    metaText = `本船该物资名称的人工桶 · 共 ${bucketRows.length} 个规格桶`;
    noticeText = '无图号/无托盘物资只从人工区按物资名称点选；已登记桶只读。';
  }
  resolvedKind = targetKind;
  const scope = {
    key: encodeURIComponent(JSON.stringify([
      entryMode, resolvedKind, ship, selectionKey,
    ])),
    entry_mode: entryMode,
    target_kind: resolvedKind,
    ship_no: ship,
    selection_key: selectionKey,
    selection_text: entryMode === 'PALLET'
      ? `托盘号 ${selectionKey}`
      : (entryMode === 'DRAWING'
        ? `图号 ${selectionKey}`
        : `物资名称 ${selectionKey}`),
    kind_label: kindLabel,
    title_text: titleText,
    subtitle_text: `船号 ${ship}`,
    meta_text: metaText,
    notice_text: noticeText,
    target_keys: selectedTargets.map((target) => target.key),
    pallet_nos: uniquePalletNos,
    pallet_nos_text: uniquePalletNos.length ? uniquePalletNos.join('、') : '—',
    bucket_total: bucketRows.length,
    bucket_registered: registeredCount,
    bucket_unregistered: editableRows.length,
    all_registered: editableRows.length === 0,
    unregistered_total_text: unregisteredListedTotalText(bucketRows),
  };
  return {
    scope,
    bucketRows,
    editableBucketCount: editableRows.length,
    unregisteredTotalText: scope.unregistered_total_text,
  };
}

function errorCode(error) {
  return text(error?.response?.data?.error) || text(error?.code) || '';
}

function errorStatus(error) {
  if (error?.statusCode !== null && error?.statusCode !== undefined) {
    return Number(error.statusCode);
  }
  if (error?.response?.statusCode !== null
    && error?.response?.statusCode !== undefined) {
    return Number(error.response.statusCode);
  }
  return Number.NaN;
}

function isAlreadyRegisteredError(error) {
  return errorCode(error) === 'prewarehouse_drawing_count_already_registered';
}

function isSessionClosedError(error) {
  return errorCode(error) === 'prewarehouse_drawing_count_session_closed';
}

function isCountConflictError(error) {
  return errorStatus(error) === 409
    || isAlreadyRegisteredError(error)
    || isSessionClosedError(error);
}

function diagnosticText(diagnostics) {
  const list = Array.isArray(diagnostics) ? diagnostics : [];
  const messages = [];
  for (const diagnostic of list) {
    const code = text(diagnostic?.code);
    const message = DIAGNOSTIC_MESSAGES[code] || '请检查登记内容';
    if (!messages.includes(message)) messages.push(message);
    if (messages.length >= 3) break;
  }
  return messages.join('；');
}

function describeCountError(error, fallback = '操作失败，请稍后重试') {
  const code = errorCode(error);
  const status = errorStatus(error);
  if (code === 'prewarehouse_drawing_count_already_registered') {
    return '该对象规格桶已登记，不能重复登记或修改';
  }
  if (code === 'prewarehouse_drawing_count_session_closed') {
    return '该送货单已标记清点完毕，只能查看不能继续操作';
  }
  if (code === 'prewarehouse_drawing_count_session_not_found') {
    return '清点会话不存在，请返回清单刷新后重试';
  }
  if (code === 'prewarehouse_drawing_group_not_found') {
    return '登记对象不在当前单的允许候选范围内，请刷新后重新选择';
  }
  if (code === 'prewarehouse_drawing_count_registration_invalid') {
    const details = diagnosticText(error?.response?.data?.diagnostics);
    return details
      ? `登记数据未通过校验：${details}`
      : '登记数据未通过校验，请核对本次总数、规格桶数量、实际库位和照片后重新提交';
  }
  if (code === 'prewarehouse_drawing_count_request_invalid') {
    return '请求内容无效，请返回清单后重试';
  }
  if (code === 'file_too_large' || status === 413) {
    return '吊牌照片过大，请重新拍摄后上传';
  }
  if (code === 'unsupported_file_type' || status === 415) {
    return '照片格式不受支持，请重新拍摄后上传';
  }
  if (code === 'file_required') return '未选择吊牌照片';
  if (code === 'role_forbidden' || status === 403) {
    return '当前账号没有该仓库的清点权限';
  }
  if (status === 404) return '记录不存在，请刷新清单后重试';
  if (status === 409) return '会话状态已变化，请重新加载当前送货单后重试';
  if (status === 422) return '登记数据未通过校验，请核对后重新提交';
  if (error?.networkError || status === 0) {
    return '网络连接失败，请检查网络后重试';
  }
  if (status >= 500) return '服务暂时不可用，请稍后重试';
  if (status === 400) return '请求内容不正确，请刷新后重试';
  return fallback;
}

function shouldRefreshUnexpectedSession(error) {
  const status = errorStatus(error);
  const code = errorCode(error);
  return status === 409
    || status === 422
    || status === 404
    || code === 'prewarehouse_inbound_exception_conflict'
    || code === 'prewarehouse_inbound_exception_invalid'
    || code === 'prewarehouse_drawing_count_session_not_found'
    || code === 'prewarehouse_drawing_count_session_closed';
}

function unexpectedFieldFromError(error) {
  const data = error?.response?.data || {};
  const code = text(data.error) || text(error?.code);
  if (errorStatus(error) !== 422 && code !== 'prewarehouse_inbound_exception_invalid') {
    return '';
  }
  const raw = text(data.field);
  if (raw.startsWith('label_photo_ids')) return 'label_photo_ids';
  return [
    'target_kind',
    'ship_no',
    'pallet_no',
    'drawing_no',
    'item_name',
    'material_spec',
    'actual_quantity',
    'actual_storage_location',
  ].includes(raw) ? raw : '';
}

function describeUnexpectedReceiptError(
  error,
  fallback = '计划外到货登记失败，请稍后重试',
) {
  const data = error?.response?.data || {};
  const code = text(data.error) || text(error?.code);
  const status = errorStatus(error);
  const reason = text(data.reason);
  const serverMessage = text(data.message);
  const diagnostics = Array.isArray(data.diagnostics) ? data.diagnostics : [];
  const diagnosticMessages = Array.from(new Set(
    diagnostics.map((item) => text(item?.message)).filter(Boolean),
  )).slice(0, 3);
  const withDiagnostics = (message) => {
    const extras = diagnosticMessages.filter((item) => !message.includes(item));
    return extras.length ? `${message}：${extras.join('；')}` : message;
  };

  if (reason && UNEXPECTED_CONFLICT_MESSAGES[reason]) {
    const mapped = UNEXPECTED_CONFLICT_MESSAGES[reason];
    return serverMessage && serverMessage !== mapped
      ? `${mapped}（${serverMessage}）`
      : mapped;
  }
  if (diagnosticMessages.length) {
    return withDiagnostics(serverMessage || '计划外到货信息未通过校验，请核对后重试');
  }
  if (code === 'prewarehouse_drawing_count_session_closed') {
    return serverMessage || '该送货单已标记清点完毕，只能查看不能继续登记';
  }
  if (code === 'prewarehouse_drawing_count_session_not_found') {
    return '清点会话不存在，请返回清单刷新后重试';
  }
  if (code === 'prewarehouse_inbound_exception_invalid' || status === 422) {
    return serverMessage || '计划外到货信息未通过校验，请核对后重试';
  }
  if (code === 'prewarehouse_inbound_exception_conflict') {
    return serverMessage || '本单状态已变化，请核对计划外记录后重试';
  }
  if (code === 'role_forbidden' || status === 403) {
    return '当前账号没有该仓库的入库登记权限';
  }
  if (code === 'file_too_large' || status === 413) {
    return '照片过大，请重新拍摄后上传';
  }
  if (code === 'unsupported_file_type' || status === 415) {
    return '照片格式不受支持，请重新拍摄后上传';
  }
  if (status === 404) return '记录不存在，请返回清单刷新后重试';
  if (status === 409) return serverMessage || '会话状态已变化，请重新加载后重试';
  if (error?.networkError || status === 0) {
    return '网络连接失败，请检查网络后重试';
  }
  if (status >= 500) return '服务暂时不可用，请稍后重试';
  if (status === 400) return '请求内容不正确，请刷新后重试';
  return serverMessage || fallback;
}

module.exports = {
  COUNT_ROLES,
  DRAWING_COUNTING_BASE,
  QUANTITY_MAX_TEXT,
  UNEXPECTED_KIND_OPTIONS,
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildLabelPhotoPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildUnexpectedReceiptPayload,
  buildUnexpectedReceiptsPath,
  buildSelectionScope,
  buildSessionPath,
  closeConfirmText,
  decorateAllocation,
  decorateBucket,
  decorateDeliveryNote,
  decorateLabelPhotoUpload,
  decorateRegistration,
  decorateSession,
  decorateSessionPayload,
  decorateTarget,
  decorateUnexpectedReceipt,
  describeCountError,
  describeUnexpectedReceiptError,
  hasPrewarehouseCountAccess,
  isAlreadyRegisteredError,
  isCountConflictError,
  isFullListedQuantity,
  isSessionClosedError,
  isValidActualQuantity,
  needsPrewarehouseCountPermission,
  normalizeQuantity,
  prewarehouseCountAccessError,
  quantityToUnits,
  resolutionHint,
  resolveDrawingLookup,
  resolvePalletLookup,
  resolveTargetCandidates,
  unregisteredListedTotalText,
  shouldRefreshUnexpectedSession,
  unexpectedFieldFromError,
  validLookupValue,
  validateRegistrationForm,
  validateUnexpectedReceiptForm,
};

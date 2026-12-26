const { formatBeijing } = require('./time');
const { formatQuantity } = require('./quantity');

const COUNT_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER'];
const DRAWING_COUNTING_BASE = '/shipyard/prewarehouse/drawing-counting';
const DELIVERY_NOTES_PATH = `${DRAWING_COUNTING_BASE}/delivery-notes`;
const SESSIONS_PATH = `${DRAWING_COUNTING_BASE}/sessions`;
const QUANTITY_MAX_TEXT = '99999999999999.9999';
const QUANTITY_MAX_INTEGER = '99999999999999';
const QUANTITY_PATTERN = /^\+?(?:\d+(?:\.\d{0,4})?|\.\d{1,4})$/;
const STATUS_LABELS = {
  NOT_STARTED: '未开始',
  OPEN: '登记中',
  CLOSED: '已清点完毕',
};
const RECOGNITION_LABELS = {
  OK: '已识别候选，请核对',
  UNREADABLE: '未识别清楚，可手工输入图号',
  FAILED: '识别暂不可用，可手工输入图号',
};
const DIAGNOSTIC_MESSAGES = {
  INVALID_REGISTRATION_BODY: '登记内容格式不正确',
  INVALID_GROUP_KIND: '登记组类型不正确',
  INVALID_SHIP_NO: '船号不符合要求',
  WRONG_KIND_FIELD: '登记对象身份字段不匹配',
  INVALID_DRAWING_NO: '图号不符合要求',
  INVALID_ITEM_NAME: '物资名称不符合要求',
  INVALID_ACTUAL_QUANTITY: '实收数量须为不超过上限的非负数，最多 4 位小数',
  INVALID_ACTUAL_STORAGE_LOCATION: '实际库位不能为空，最多 255 个字符',
  INVALID_LABEL_PHOTO_IDS: '照片信息格式不正确',
  INVALID_LABEL_PHOTO_ID: '存在无效的照片信息',
  DUPLICATE_LABEL_PHOTO_ID: '同一张照片不能重复提交',
  LABEL_PHOTO_NOT_USABLE: '有照片不属于当前会话或已失效，请重新拍摄上传',
  LABEL_PHOTO_ALREADY_BOUND: '有照片已经绑定到其他登记，请重新拍摄上传',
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
  return {
    ...raw,
    status,
    status_label: STATUS_LABELS[status] || status,
    status_class: statusClass(status),
    ship_nos_text: ships.length ? ships.join('、') : '—',
    drawing_total: countNumber(raw.drawing_total),
    drawing_registered: countNumber(raw.drawing_registered),
    drawing_unregistered: countNumber(raw.drawing_unregistered),
    manual_total: countNumber(raw.manual_total),
    manual_registered: countNumber(raw.manual_registered),
    manual_unregistered: countNumber(raw.manual_unregistered),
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
    + `当前未登记图号组 ${countNumber(current.drawing_unregistered)} 组、`
    + `无图号物资 ${countNumber(current.manual_unregistered)} 组。`
    + '确认标记清点完毕吗？';
}

function decorateRegistration(registration) {
  const raw = registration || {};
  const photos = (Array.isArray(raw.label_photos) ? raw.label_photos : []).map((photo) => ({
    ...photo,
    photo_id: text(photo?.photo_id),
    file_name: text(photo?.file_name) || '吊牌照片',
  }));
  return {
    ...raw,
    record_id: text(raw.record_id),
    actual_quantity: quantityText(raw.actual_quantity),
    actual_quantity_text: formatQuantity(raw.actual_quantity),
    actual_storage_location_text: text(raw.actual_storage_location) || '—',
    recorded_by_text: text(raw.recorded_by) || '—',
    recorded_at_text: formatBeijing(raw.recorded_at) || '—',
    label_photos: photos,
    photo_count: photos.length,
    photo_summary_text: photos.length ? `${photos.length} 张` : '0 张',
  };
}

function decorateLine(line) {
  const raw = line || {};
  return {
    ...raw,
    line_id: text(raw.line_id),
    pallet_no_text: text(raw.pallet_no) || '—',
    pallet_description_text: text(raw.pallet_description) || '—',
    drawing_no_text: text(raw.drawing_no) || '—',
    item_name_text: text(raw.item_name) || '—',
    unit_text: text(raw.unit) || '—',
    listed_quantity_text: formatQuantity(raw.listed_quantity),
  };
}

function groupIdentity(group) {
  const kind = text(group?.group_kind) === 'MANUAL' ? 'MANUAL' : 'DRAWING';
  const ship = text(group?.ship_no);
  const key = kind === 'MANUAL' ? text(group?.item_name) : text(group?.drawing_no);
  return { kind, ship, key };
}

function decorateGroup(group) {
  const raw = group || {};
  const identity = groupIdentity(raw);
  const kind = identity.kind;
  const palletNos = textList(raw.pallet_nos);
  const descriptions = textList(raw.pallet_descriptions);
  const itemNames = textList(raw.item_names);
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).map(decorateLine);
  const listedLineCount = Number(raw.line_count);
  const registered = raw.registered === true;
  const registration = registered && raw.registration
    ? decorateRegistration(raw.registration)
    : null;
  return {
    ...raw,
    key: encodeURIComponent(JSON.stringify([kind, identity.ship, identity.key])),
    group_kind: kind,
    group_kind_label: kind === 'MANUAL' ? '无图号物资' : '图号组',
    title_text: kind === 'MANUAL'
      ? (text(raw.item_name) || '—')
      : `图号 ${text(raw.drawing_no) || '—'}`,
    ship_no_text: identity.ship || '—',
    drawing_no_text: kind === 'DRAWING' ? (text(raw.drawing_no) || '—') : '—',
    item_name_text: kind === 'MANUAL' ? (text(raw.item_name) || '—') : '—',
    pallet_nos: palletNos,
    pallet_nos_text: palletNos.length ? palletNos.join('、') : '无托盘号',
    pallet_descriptions_text: descriptions.length ? descriptions.join('、') : '—',
    item_names_text: itemNames.length ? itemNames.join('、') : '—',
    line_count: Number.isFinite(listedLineCount) && listedLineCount >= 0
      ? listedLineCount
      : lines.length,
    listed_quantity_total_text: formatQuantity(raw.listed_quantity_total),
    registered,
    registration,
    lines,
  };
}

function decorateSessionPayload(payload) {
  const source = payload || {};
  const groups = (Array.isArray(source.groups) ? source.groups : [])
    .filter((group) => ['DRAWING', 'MANUAL'].includes(text(group?.group_kind)))
    .map(decorateGroup);
  return {
    session: decorateSession(source.session || {}),
    groups,
    manualGroups: groups.filter((group) => group.group_kind === 'MANUAL'),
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

function validateRegistrationForm(form) {
  const input = form || {};
  const errors = [];
  const rawQuantity = quantityText(input.actualQuantity);
  if (!rawQuantity) {
    errors.push({ field: 'actual_quantity', message: '请填写实收数量' });
  } else if (!isValidActualQuantity(rawQuantity)) {
    errors.push({
      field: 'actual_quantity',
      message: `实收数量须为不超过 ${QUANTITY_MAX_TEXT} 的非负数，最多 4 位小数`,
    });
  }
  const location = text(input.actualStorageLocation);
  if (!location) {
    errors.push({ field: 'actual_storage_location', message: '请填写实际库位' });
  } else if (Array.from(location).length > 255) {
    errors.push({
      field: 'actual_storage_location',
      message: '实际库位最多 255 个字符',
    });
  }
  const photoIds = Array.isArray(input.labelPhotoIds)
    ? input.labelPhotoIds.map(text).filter(Boolean)
    : [];
  if (!photoIds.length) {
    errors.push({
      field: 'label_photo_ids',
      message: '请至少上传一张本组整张吊牌照片',
    });
  }
  return { ok: errors.length === 0, errors };
}

function buildRegistrationPayload(group, form) {
  const source = group || {};
  const input = form || {};
  const kind = text(source.group_kind) === 'MANUAL' ? 'MANUAL' : 'DRAWING';
  const photoIds = Array.from(new Set(
    (Array.isArray(input.labelPhotoIds) ? input.labelPhotoIds : [])
      .map(text)
      .filter(Boolean),
  ));
  const common = {
    group_kind: kind,
    ship_no: text(source.ship_no),
  };
  if (kind === 'DRAWING') {
    common.drawing_no = text(source.drawing_no);
  } else {
    common.item_name = text(source.item_name);
  }
  return {
    ...common,
    actual_quantity: normalizeQuantity(input.actualQuantity),
    actual_storage_location: text(input.actualStorageLocation),
    label_photo_ids: photoIds,
  };
}

function matchDrawingGroups(groups, rawDrawingNo) {
  const drawingNo = text(rawDrawingNo);
  if (!drawingNo) return [];
  return (Array.isArray(groups) ? groups : []).filter((group) => (
    text(group?.group_kind) === 'DRAWING'
    && text(group?.drawing_no) === drawingNo
  ));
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
    return '该图号组已登记，不能重复登记或修改';
  }
  if (code === 'prewarehouse_drawing_count_session_closed') {
    return '该送货单已标记清点完毕，只能查看不能继续操作';
  }
  if (code === 'prewarehouse_drawing_count_session_not_found') {
    return '清点会话不存在，请返回清单刷新后重试';
  }
  if (code === 'prewarehouse_drawing_count_registration_invalid') {
    const details = diagnosticText(error?.response?.data?.diagnostics);
    return details
      ? `登记数据未通过校验：${details}`
      : '登记数据未通过校验，请核对实收数量、实际库位和照片后重新提交';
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

module.exports = {
  COUNT_ROLES,
  DRAWING_COUNTING_BASE,
  QUANTITY_MAX_TEXT,
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildLabelPhotoPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSessionPath,
  closeConfirmText,
  decorateDeliveryNote,
  decorateGroup,
  decorateLabelPhotoUpload,
  decorateRegistration,
  decorateSession,
  decorateSessionPayload,
  describeCountError,
  hasPrewarehouseCountAccess,
  isAlreadyRegisteredError,
  isCountConflictError,
  isSessionClosedError,
  isValidActualQuantity,
  matchDrawingGroups,
  needsPrewarehouseCountPermission,
  normalizeQuantity,
  prewarehouseCountAccessError,
  validateRegistrationForm,
};

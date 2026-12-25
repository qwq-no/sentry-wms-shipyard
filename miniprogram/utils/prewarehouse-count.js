const { formatBeijing } = require('./time');
const { formatQuantity } = require('./quantity');

const COUNT_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER'];
const DELIVERY_NOTES_PATH = '/shipyard/prewarehouse/counting/delivery-notes';
const SESSIONS_PATH = '/shipyard/prewarehouse/counting/sessions';
const QUANTITY_MAX_TEXT = '99999999999999.9999';
const QUANTITY_MAX_INTEGER = '99999999999999';
const QUANTITY_PATTERN = /^\+?(?:\d+(?:\.\d{0,4})?|\.\d{1,4})$/;
const STATUS_LABELS = {
  NOT_STARTED: '未开始',
  OPEN: '登记中',
  CLOSED: '已结束',
};
const DIAGNOSTIC_MESSAGES = {
  INVALID_REGISTRATION_BODY: '登记内容格式不正确',
  INVALID_OBJECT_TYPE: '登记对象类型不正确',
  INVALID_OBJECT_ID: '登记对象标识不正确',
  INVALID_ACTUAL_STORAGE_LOCATION: '实际库位不符合要求',
  INVALID_LINES: '登记物资行不能为空',
  INVALID_LINE: '登记物资行格式不正确',
  INVALID_LINE_ID: '物资行标识不正确',
  DUPLICATE_LINE_ID: '同一物资行重复出现',
  INVALID_ACTUAL_QUANTITY: '实际数量须为不超过上限的非负数，最多 4 位小数',
  OBJECT_NOT_IN_SESSION: '登记对象不属于当前送货单',
  MISSING_LINE: '有物资行未填写',
  UNEXPECTED_LINE: '包含不属于当前对象的物资行',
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

function hasPrewarehouseCountAccess(session) {
  const user = session?.user;
  const warehouseId = text(session?.warehouseId);
  return Boolean(warehouseId)
    && Boolean(user)
    && COUNT_ROLES.includes(user.role)
    && Array.isArray(user.allowed_pages)
    && user.allowed_pages.includes('inbound');
}

function needsPrewarehouseCountPermission(session) {
  return Boolean(session)
    && Boolean(text(session.warehouseId))
    && Boolean(session.user)
    && !Array.isArray(session.user.allowed_pages);
}

function prewarehouseCountAccessError(session) {
  if (!text(session?.warehouseId)) return '请先选择仓库';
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
  const ships = Array.isArray(raw.ship_nos)
    ? raw.ship_nos.map(text).filter(Boolean)
    : [];
  return {
    ...raw,
    status,
    status_label: STATUS_LABELS[status] || status,
    status_class: statusClass(status),
    ship_nos_text: ships.length ? ships.join('、') : '—',
    pallet_registered: countNumber(raw.pallet_registered),
    pallet_unregistered: countNumber(raw.pallet_unregistered),
    pallet_total: countNumber(raw.pallet_total),
    pool_registered: countNumber(raw.pool_registered),
    pool_unregistered: countNumber(raw.pool_unregistered),
    pool_total: countNumber(raw.pool_total),
    line_registered: countNumber(raw.line_registered),
    line_unregistered: countNumber(raw.line_unregistered),
    line_total: countNumber(raw.line_total),
    opened_by_text: text(raw.opened_by) || '—',
    opened_at_text: formatBeijing(raw.opened_at) || '—',
    closed_by_text: text(raw.closed_by) || '—',
    closed_at_text: formatBeijing(raw.closed_at) || '—',
  };
}

function decorateCountSession(session) {
  const base = decorateDeliveryNote(session);
  const status = base.status;
  const palletUnregistered = base.pallet_unregistered;
  const poolUnregistered = base.pool_unregistered;
  const palletRegistered = base.pallet_registered;
  const poolRegistered = base.pool_registered;
  return {
    ...base,
    is_open: status === 'OPEN',
    is_closed: status === 'CLOSED',
    unregistered_total: palletUnregistered + poolUnregistered,
    registered_total: palletRegistered + poolRegistered,
  };
}

function closeConfirmText(session) {
  const current = session || {};
  return `当前还有未登记托盘 ${countNumber(current.pallet_unregistered)} 托、`
    + `无托盘货池 ${countNumber(current.pool_unregistered)} 池、`
    + `未登记行 ${countNumber(current.line_unregistered)} 行。`
    + '结束后不能再登记，确认结束本次送货单清点吗？';
}

function decorateRegistration(registration) {
  const raw = registration || {};
  return {
    ...raw,
    record_id: text(raw.record_id),
    actual_storage_location_text: text(raw.actual_storage_location) || '—',
    recorded_by_text: text(raw.recorded_by) || '—',
    recorded_at_text: formatBeijing(raw.recorded_at) || '—',
    lines: (Array.isArray(raw.lines) ? raw.lines : []).map((line) => ({
      ...line,
      line_id: text(line.line_id),
      actual_quantity: quantityText(line.actual_quantity),
      actual_quantity_text: formatQuantity(line.actual_quantity),
    })),
  };
}

function decorateCountObject(object) {
  const raw = object || {};
  const objectType = text(raw.object_type) || 'PALLET_GROUP';
  const objectId = text(raw.object_id);
  const registered = raw.registered === true;
  const registration = registered ? decorateRegistration(raw.registration) : null;
  const actualByLine = new Map(
    (registration?.lines || []).map((line) => [line.line_id, line]),
  );
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).map((line) => {
    const lineId = text(line.line_id);
    const actual = actualByLine.get(lineId);
    const actualQuantity = actual ? actual.actual_quantity : '';
    return {
      ...line,
      line_id: lineId,
      drawing_no_text: text(line.drawing_no) || '—',
      item_name_text: text(line.item_name) || '—',
      unit_text: text(line.unit) || '—',
      listed_quantity_text: formatQuantity(line.listed_quantity),
      actual_quantity: actualQuantity,
      actual_quantity_text: actual ? formatQuantity(actual.actual_quantity) : '—',
      error: '',
    };
  });
  return {
    ...raw,
    key: `${objectType}:${objectId}`,
    object_type: objectType,
    object_id: objectId,
    object_type_label: objectType === 'POOL' ? '无托盘货池' : '托盘',
    is_pool: objectType === 'POOL',
    registered,
    ship_no_text: text(raw.ship_no) || '—',
    pallet_no_text: text(raw.pallet_no) || '无托盘',
    pallet_description_text: text(raw.pallet_description) || '—',
    item_name_text: text(raw.item_name) || '—',
    specification_text: text(raw.specification) || '—',
    item_count: countNumber(raw.item_count),
    listed_quantity_total_text: formatQuantity(raw.listed_quantity_total),
    registration,
    lines,
  };
}

function decorateCountPayload(payload) {
  const source = payload || {};
  return {
    session: decorateCountSession(source.session || {}),
    objects: (Array.isArray(source.objects) ? source.objects : [])
      .map(decorateCountObject),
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

function validateRegistrationForm(lines, actualStorageLocation) {
  const errors = [];
  const location = text(actualStorageLocation);
  if (!location) {
    errors.push({
      field: 'actual_storage_location',
      message: '请填写实际库位',
    });
  } else if (Array.from(location).length > 255) {
    errors.push({
      field: 'actual_storage_location',
      message: '实际库位最多 255 个字符',
    });
  }
  const list = Array.isArray(lines) ? lines : [];
  if (!list.length) {
    errors.push({ field: 'lines', message: '该对象没有可登记的物资行' });
  }
  list.forEach((line, index) => {
    const raw = quantityText(line.actual_quantity);
    if (!raw) {
      errors.push({
        field: 'actual_quantity',
        index,
        message: `第 ${index + 1} 行请填写实际数量`,
      });
    } else if (!isValidActualQuantity(raw)) {
      errors.push({
        field: 'actual_quantity',
        index,
        message: `第 ${index + 1} 行实际数量须为不超过 ${QUANTITY_MAX_TEXT} 的非负数，最多 4 位小数`,
      });
    }
  });
  return { ok: errors.length === 0, errors };
}

function buildRegistrationPayload(object, actualStorageLocation) {
  const source = object || {};
  return {
    object_type: source.object_type,
    object_id: source.object_id,
    actual_storage_location: text(actualStorageLocation),
    lines: (Array.isArray(source.lines) ? source.lines : []).map((line) => ({
      line_id: line.line_id,
      actual_quantity: normalizeQuantity(line.actual_quantity),
    })),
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
  return errorCode(error) === 'prewarehouse_count_already_registered';
}

function isSessionClosedError(error) {
  return errorCode(error) === 'prewarehouse_count_session_closed';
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
  if (code === 'prewarehouse_count_already_registered') {
    return '该对象已登记，不能重复登记';
  }
  if (code === 'prewarehouse_count_session_closed') {
    return '该送货单清点已结束，不能继续登记或重新打开';
  }
  if (code === 'prewarehouse_delivery_note_not_found') {
    return '该送货单已不存在，请刷新清单后重试';
  }
  if (code === 'prewarehouse_count_session_not_found') {
    return '清点会话不存在，请返回清单刷新后重试';
  }
  if (code === 'prewarehouse_count_registration_invalid') {
    const details = diagnosticText(error?.response?.data?.diagnostics);
    return details
      ? `登记数据未通过校验：${details}`
      : '登记数据未通过校验，请核对全部实际数量和实际库位后重新提交';
  }
  if (code === 'prewarehouse_count_request_invalid') {
    return '请求内容无效，请返回清单后重试';
  }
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

function matchesObjectKeyword(object, keyword) {
  const query = text(keyword).toLowerCase();
  if (!query) return true;
  const raw = object || {};
  const parts = [
    raw.ship_no,
    raw.pallet_no,
    raw.item_name,
    raw.specification,
  ];
  for (const line of Array.isArray(raw.lines) ? raw.lines : []) {
    parts.push(line.item_name, line.drawing_no);
  }
  return parts
    .map((part) => text(part).toLowerCase())
    .join(' ')
    .includes(query);
}

function filterObjectsByKeyword(objects, keyword) {
  const list = Array.isArray(objects) ? objects : [];
  return list.filter((object) => matchesObjectKeyword(object, keyword));
}

function visibleObjectsForTab(objects, activeTab, keyword) {
  const registered = activeTab === 'registered';
  const tabObjects = (Array.isArray(objects) ? objects : [])
    .filter((object) => Boolean(object.registered) === registered);
  return filterObjectsByKeyword(tabObjects, keyword);
}

function groupVisibleObjects(objects) {
  const palletObjects = [];
  const poolObjects = [];
  for (const object of Array.isArray(objects) ? objects : []) {
    if (object.is_pool || object.object_type === 'POOL') {
      poolObjects.push(object);
    } else {
      palletObjects.push(object);
    }
  }
  return { palletObjects, poolObjects };
}

function exactPalletMatches(objects, rawPalletNo) {
  const palletNo = text(rawPalletNo);
  if (!palletNo) return [];
  return (Array.isArray(objects) ? objects : [])
    .filter((object) => text(object.pallet_no) === palletNo);
}

function mergeDraftIntoObject(freshObject, draftObject) {
  if (!freshObject || !draftObject || freshObject.registered) return freshObject;
  const draftByLine = new Map(
    (Array.isArray(draftObject.lines) ? draftObject.lines : [])
      .map((line) => [line.line_id, line]),
  );
  return {
    ...freshObject,
    lines: (Array.isArray(freshObject.lines) ? freshObject.lines : [])
      .map((line) => {
        const draft = draftByLine.get(line.line_id);
        return draft
          ? {
            ...line,
            actual_quantity: draft.actual_quantity || '',
            error: draft.error || '',
          }
          : line;
      }),
  };
}

module.exports = {
  COUNT_ROLES,
  QUANTITY_MAX_TEXT,
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSessionPath,
  closeConfirmText,
  decorateCountObject,
  decorateCountPayload,
  decorateCountSession,
  decorateDeliveryNote,
  describeCountError,
  exactPalletMatches,
  filterObjectsByKeyword,
  groupVisibleObjects,
  hasPrewarehouseCountAccess,
  isAlreadyRegisteredError,
  isCountConflictError,
  isSessionClosedError,
  isValidActualQuantity,
  matchesObjectKeyword,
  mergeDraftIntoObject,
  needsPrewarehouseCountPermission,
  normalizeQuantity,
  prewarehouseCountAccessError,
  validateRegistrationForm,
  visibleObjectsForTab,
};

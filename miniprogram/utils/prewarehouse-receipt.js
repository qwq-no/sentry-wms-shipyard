const { formatQuantity } = require('./quantity');

const RECEIPT_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER'];
const PAGE_LIMIT = 200;
const QUANTITY_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function hasInboundPagePermission(user) {
  return !Array.isArray(user?.allowed_pages)
    || user.allowed_pages.includes('inbound');
}

function hasPrewarehouseReceiptAccess(session) {
  const user = session?.user;
  return Boolean(session?.warehouseId)
    && Boolean(user)
    && RECEIPT_ROLES.includes(user.role)
    && hasInboundPagePermission(user);
}

function isPendingGroup(group) {
  return Boolean(group) && group.actual_quantity_total === null;
}

function filterGroups(groups, keyword) {
  const query = text(keyword).toLowerCase();
  if (!query) return Array.isArray(groups) ? groups.slice() : [];
  return (Array.isArray(groups) ? groups : []).filter((group) => (
    text(group.ship_no).toLowerCase().includes(query)
    || text(group.pallet_no).toLowerCase().includes(query)
  ));
}

// Read every page from the server before removing received groups locally.
async function fetchPendingGroups(loadPage, { pageSize = PAGE_LIMIT } = {}) {
  const all = [];
  let offset = 0;
  while (true) {
    const payload = await loadPage({ limit: pageSize, offset });
    const pageGroups = Array.isArray(payload?.pallet_groups)
      ? payload.pallet_groups
      : [];
    all.push(...pageGroups);
    offset += pageGroups.length;
    if (!pageGroups.length) break;
    const total = Number(payload?.total);
    if (Number.isFinite(total)) {
      if (offset >= total) break;
    } else if (pageGroups.length < pageSize) {
      break;
    }
  }
  return all.filter(isPendingGroup);
}

function decoratePalletGroup(group) {
  return {
    ...group,
    listed_quantity_total_text: formatQuantity(group.listed_quantity_total),
  };
}

function hasNonZeroDecimal(value) {
  const raw = text(value);
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return false;
  return /[1-9]/.test(raw);
}

function receiptBlockReason(detail) {
  const group = detail?.pallet_group;
  if (!group) return '';
  const items = Array.isArray(detail.items) ? detail.items : [];
  if (
    detail.receipt
    || group.actual_quantity_total !== null
    || items.some((item) => text(item.actual_quantity) !== '')
  ) {
    return '该托盘组已登记实收，不能再次提交';
  }
  if (items.some((item) => hasNonZeroDecimal(item.outbound_quantity))) {
    return '该托盘组已有累计出库数量，不能登记实收';
  }
  if (!items.length) return '该托盘组没有可实收的物资明细';
  return '';
}

function receiptDetailView(payload) {
  const detail = payload || {};
  const group = detail.pallet_group || {};
  const blockReason = receiptBlockReason(detail);
  const items = (Array.isArray(detail.items) ? detail.items : []).map((item) => ({
    ...item,
    listed_quantity_text: formatQuantity(item.listed_quantity),
    actual_quantity_text: formatQuantity(item.actual_quantity),
    actual_quantity: '',
    error: '',
  }));
  return {
    detail: {
      ...detail,
      receipt: detail.receipt || null,
      pallet_group: {
        ...group,
        listed_quantity_total_text: formatQuantity(group.listed_quantity_total),
        actual_quantity_total_text: formatQuantity(group.actual_quantity_total),
        inventory_quantity_total_text: formatQuantity(group.inventory_quantity_total),
        difference_quantity_total_text: formatQuantity(group.difference_quantity_total),
      },
    },
    items,
    blockReason,
    canSubmit: !blockReason,
  };
}

function validateReceiptForm(items, actualStorageLocation) {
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
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    errors.push({ field: 'items', message: '该托盘组没有可实收的物资明细' });
  }
  list.forEach((item, index) => {
    const raw = text(item.actual_quantity);
    if (!raw) {
      errors.push({
        field: 'actual_quantity',
        index,
        message: `第 ${index + 1} 行请填写实收数量`,
      });
    } else if (!QUANTITY_PATTERN.test(raw)) {
      errors.push({
        field: 'actual_quantity',
        index,
        message: `第 ${index + 1} 行实收数量请填写非负数字`,
      });
    }
  });
  return { ok: errors.length === 0, errors };
}

function buildReceiptPayload(items, actualStorageLocation, note) {
  const payload = {
    items: (Array.isArray(items) ? items : []).map((item) => ({
      item_id: item.item_id,
      actual_quantity: text(item.actual_quantity),
    })),
    actual_storage_location: text(actualStorageLocation),
  };
  const trimmedNote = text(note);
  if (trimmedNote) payload.note = trimmedNote;
  return payload;
}

function isReceiptConflict(error) {
  const code = error?.code || error?.response?.data?.error || '';
  return error?.statusCode === 409
    || code === 'prewarehouse_receipt_already_recorded'
    || code === 'prewarehouse_receipt_state_conflict';
}

function describeReceiptError(error) {
  const payload = error?.response?.data || {};
  const code = payload.error || error?.code || '';
  const diagnostics = Array.isArray(payload.diagnostics)
    ? payload.diagnostics
    : [];
  const diagnosticText = diagnostics
    .map((item) => text(item?.message))
    .filter(Boolean)
    .slice(0, 3)
    .join('；');
  if (code === 'prewarehouse_receipt_invalid') {
    const base = text(payload.message) || '实收数据校验失败，整批未写入';
    return diagnosticText ? `${base}：${diagnosticText}` : base;
  }
  if (code === 'prewarehouse_receipt_already_recorded') {
    return '该托盘组已经登记过实收，不能再次覆盖';
  }
  if (code === 'prewarehouse_receipt_state_conflict') {
    const base = text(payload.message) || '该托盘组状态已变化，不能登记实收';
    return `${base}，请刷新后重试`;
  }
  if (error?.statusCode === 403 || code === 'role_forbidden') {
    return '当前账号没有该仓库的实收权限';
  }
  if (error?.networkError || error?.statusCode === 0) {
    return '网络连接失败，请检查网络后重试，已填写内容已保留';
  }
  return text(payload.message) || text(error?.message) || '提交失败，请稍后重试';
}

function describeLoadError(error, fallback = '读取失败，请稍后重试') {
  if (error?.statusCode === 403) return '当前账号没有该仓库的实收权限';
  if (error?.networkError || error?.statusCode === 0) {
    return '网络连接失败，请检查网络后重试';
  }
  return text(error?.response?.data?.message)
    || text(error?.message)
    || fallback;
}

module.exports = {
  PAGE_LIMIT,
  RECEIPT_ROLES,
  buildReceiptPayload,
  decoratePalletGroup,
  describeLoadError,
  describeReceiptError,
  fetchPendingGroups,
  filterGroups,
  hasPrewarehouseReceiptAccess,
  isPendingGroup,
  isReceiptConflict,
  receiptBlockReason,
  receiptDetailView,
  validateReceiptForm,
};

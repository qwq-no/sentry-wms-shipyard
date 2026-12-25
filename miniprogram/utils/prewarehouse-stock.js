const { formatQuantity } = require('./quantity');
const { formatBeijing } = require('./time');

const LIST_PAGE_SIZE = 50;
const IMPORT_PAGE_SIZE = 200;
const OBJECTS_PATH = '/shipyard/prewarehouse/in-stock-objects';
const LOCATIONS_PATH = '/shipyard/prewarehouse/in-stock-locations';

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function optionalText(value) {
  const raw = text(value);
  return raw || '—';
}

function isLocationMissing(value) {
  return text(value) === '';
}

function locationLabel(value) {
  return isLocationMissing(value) ? '未记录库位' : String(value);
}

function hasPrewarehouseStockAccess(session) {
  const user = session?.user;
  return Boolean(text(session?.warehouseId))
    && Boolean(user)
    && Array.isArray(user.allowed_pages)
    && user.allowed_pages.includes('inbound');
}

function uniqueTexts(values) {
  const seen = new Set();
  const result = [];
  for (const value of Array.isArray(values) ? values : []) {
    const normalized = text(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function normalizeHasPallet(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return null;
}

function normalizeStockFilters(filters) {
  const source = filters || {};
  return {
    q: text(source.q),
    locations: uniqueTexts(source.locations),
    locationMissing: Boolean(source.locationMissing),
    deliveryNotes: uniqueTexts(source.deliveryNotes),
    importIds: uniqueTexts(source.importIds),
    hasPallet: normalizeHasPallet(source.hasPallet),
  };
}

function appendParam(parts, key, value) {
  parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
}

function filterQueryParts(filters, { includeLocation = true } = {}) {
  const normalized = normalizeStockFilters(filters);
  const parts = [];
  if (normalized.q) appendParam(parts, 'q', normalized.q);
  if (includeLocation) {
    for (const location of normalized.locations) {
      appendParam(parts, 'actual_storage_location', location);
    }
    if (normalized.locationMissing) {
      appendParam(parts, 'location_missing', 'true');
    }
  }
  for (const deliveryNote of normalized.deliveryNotes) {
    appendParam(parts, 'delivery_note_no', deliveryNote);
  }
  for (const importId of normalized.importIds) {
    appendParam(parts, 'import_id', importId);
  }
  if (normalized.hasPallet !== null) {
    appendParam(parts, 'has_pallet', String(normalized.hasPallet));
  }
  return parts;
}

function buildInStockObjectsPath({ warehouseId, filters, offset = 0 } = {}) {
  const parts = [];
  appendParam(parts, 'warehouse_id', text(warehouseId));
  appendParam(parts, 'limit', LIST_PAGE_SIZE);
  appendParam(parts, 'offset', offset);
  parts.push(...filterQueryParts(filters));
  return `${OBJECTS_PATH}?${parts.join('&')}`;
}

function buildInStockLocationsPath({ warehouseId, filters } = {}) {
  const parts = [];
  appendParam(parts, 'warehouse_id', text(warehouseId));
  parts.push(...filterQueryParts(filters, { includeLocation: false }));
  return `${LOCATIONS_PATH}?${parts.join('&')}`;
}

function buildUnfilteredLocationsPath(warehouseId) {
  const parts = [];
  appendParam(parts, 'warehouse_id', text(warehouseId));
  return `${LOCATIONS_PATH}?${parts.join('&')}`;
}

function buildImportFacetsPath(warehouseId, offset = 0) {
  const parts = [];
  appendParam(parts, 'warehouse_id', text(warehouseId));
  appendParam(parts, 'limit', IMPORT_PAGE_SIZE);
  appendParam(parts, 'offset', offset);
  return `${OBJECTS_PATH}?${parts.join('&')}`;
}

function buildInStockDetailPath(objectId) {
  return `${OBJECTS_PATH}/${encodeURIComponent(text(objectId))}`;
}

function hasActiveStockFilters(filters) {
  const normalized = normalizeStockFilters(filters);
  return Boolean(
    normalized.q
    || normalized.locations.length
    || normalized.locationMissing
    || normalized.deliveryNotes.length
    || normalized.importIds.length
    || normalized.hasPallet !== null,
  );
}

function nonLocationFilterKey(filters) {
  return filterQueryParts(filters, { includeLocation: false }).join('&');
}

function itemNamesText(names) {
  if (!Array.isArray(names)) return '—';
  const readable = names
    .map(text)
    .filter(Boolean);
  return readable.length ? readable.join('、') : '—';
}

function decorateStockObject(object) {
  const source = object || {};
  const countText = optionalText(source.item_count);
  return {
    ...source,
    ship_no_text: optionalText(source.ship_no),
    pallet_no_text: optionalText(source.pallet_no),
    actual_storage_location_text: locationLabel(source.actual_storage_location),
    item_names_text: itemNamesText(source.item_names),
    item_count_text: countText === '—' ? '—' : `${countText} 条`,
    actual_quantity_total_text: formatQuantity(source.actual_quantity_total),
  };
}

function decorateLocationBuckets(locations, filters) {
  const normalized = normalizeStockFilters(filters);
  const selected = new Set(normalized.locations);
  return (Array.isArray(locations) ? locations : []).map((bucket) => {
    const source = bucket || {};
    const missing = isLocationMissing(source.actual_storage_location);
    const objectCount = Number(source.object_count);
    return {
      ...source,
      key: missing ? 'missing-location' : `location:${String(source.actual_storage_location)}`,
      location_text: missing ? '未记录库位' : String(source.actual_storage_location),
      actual_quantity_total_text: formatQuantity(source.actual_quantity_total),
      selected: missing
        ? normalized.locationMissing
        : selected.has(text(source.actual_storage_location)),
      hasObjects: Number.isFinite(objectCount) && objectCount > 0,
    };
  });
}

function decorateImportOptions(options, filters) {
  const selected = new Set(normalizeStockFilters(filters).importIds);
  return (Array.isArray(options) ? options : []).map((option) => {
    const source = option || {};
    const importId = text(source.import_id);
    const sourceFileName = text(source.source_file_name) || importId;
    return {
      ...source,
      import_id: importId,
      source_file_name: sourceFileName,
      label: sourceFileName,
      selected: selected.has(importId),
    };
  }).filter((option) => option.import_id);
}

function normalizeObjectsPage(payload, requestedOffset = 0) {
  const objects = Array.isArray(payload?.objects)
    ? payload.objects.filter((item) => item && typeof item === 'object')
    : [];
  const parsedTotal = Number(payload?.total);
  const total = Number.isSafeInteger(parsedTotal) && parsedTotal >= 0
    ? parsedTotal
    : 0;
  const parsedOffset = Number(payload?.offset);
  const offset = Number.isSafeInteger(parsedOffset) && parsedOffset >= 0
    ? parsedOffset
    : requestedOffset;
  return { objects, total, offset };
}

function mergeUniqueStockObjects(existing, incoming) {
  const seen = new Set();
  const result = [];
  for (const object of [...(existing || []), ...(incoming || [])]) {
    const key = text(object?.object_id || object?.group_id);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(object);
  }
  return result;
}

async function fetchImportOptions(loadPage, { pageSize = IMPORT_PAGE_SIZE } = {}) {
  const options = new Map();
  let offset = 0;
  let total = null;
  while (total === null || offset < total) {
    const payload = await loadPage({ limit: pageSize, offset });
    const objects = Array.isArray(payload?.objects) ? payload.objects : [];
    const parsedTotal = Number(payload?.total);
    if (!Number.isSafeInteger(parsedTotal) || parsedTotal < 0) {
      throw new Error('来源清单响应缺少有效的数量合计');
    }
    total = parsedTotal;
    for (const object of objects) {
      const importId = text(object?.import_id);
      if (!importId || options.has(importId)) continue;
      const sourceFileName = text(object?.source_file_name) || importId;
      options.set(importId, {
        import_id: importId,
        source_file_name: sourceFileName,
        label: sourceFileName,
      });
    }
    if (!objects.length) break;
    offset += pageSize;
  }
  return Array.from(options.values());
}

function purchaseOrderText(poNo, poLineNo) {
  const po = optionalText(poNo);
  const line = optionalText(poLineNo);
  if (po === '—' && line === '—') return '—';
  return `${po} / ${line}`;
}

function decorateStockDetail(payload) {
  const object = payload?.object;
  if (!object || typeof object !== 'object') return null;
  const items = (Array.isArray(payload?.items) ? payload.items : [])
    .filter((item) => item && typeof item === 'object');
  const receipt = payload?.receipt && typeof payload.receipt === 'object'
    ? payload.receipt
    : null;
  const source = payload?.source && typeof payload.source === 'object'
    ? payload.source
    : null;
  const names = Array.isArray(object.item_names)
    ? object.item_names
    : items.map((item) => item.item_name);
  return {
    object: decorateStockObject({ ...object, item_names: names }),
    receipt: receipt ? {
      ...receipt,
      received_by_text: optionalText(receipt.received_by),
      received_at_text: optionalText(formatBeijing(receipt.received_at)),
      actual_storage_location_text: locationLabel(receipt.actual_storage_location),
      note_text: optionalText(receipt.note),
    } : {
      received_by_text: '—',
      received_at_text: '—',
      actual_storage_location_text: '—',
      note_text: '—',
    },
    source: source ? {
      ...source,
      source_file_name_text: optionalText(source.source_file_name),
      source_sheet_name_text: optionalText(source.source_sheet_name),
      imported_by_text: optionalText(source.imported_by),
      imported_at_text: optionalText(formatBeijing(source.imported_at)),
    } : {
      source_file_name_text: '—',
      source_sheet_name_text: '—',
      imported_by_text: '—',
      imported_at_text: '—',
    },
    items: items.map((item) => ({
      ...item,
      drawing_no_text: optionalText(item.drawing_no),
      item_name_text: optionalText(item.item_name),
      unit_text: optionalText(item.unit),
      actual_quantity_text: formatQuantity(item.actual_quantity),
      delivery_note_no_text: optionalText(item.delivery_note_no),
      po_no_text: optionalText(item.po_no),
      po_line_no_text: optionalText(item.po_line_no),
      po_text: purchaseOrderText(item.po_no, item.po_line_no),
      change_order_no_text: optionalText(item.change_order_no),
      supplier_text: optionalText(item.supplier),
      receipt_date_text: optionalText(item.receipt_date),
      remark_text: optionalText(item.remark),
    })),
  };
}

function describeStockError(error, fallback = '读取失败，请稍后重试') {
  if (error?.statusCode === 403) return '当前账号没有该仓库的查看权限';
  if (error?.networkError || error?.statusCode === 0) {
    return '网络连接失败，请检查网络后重试';
  }
  return text(error?.response?.data?.message)
    || text(error?.message)
    || fallback;
}

module.exports = {
  IMPORT_PAGE_SIZE,
  LIST_PAGE_SIZE,
  buildImportFacetsPath,
  buildInStockDetailPath,
  buildInStockLocationsPath,
  buildInStockObjectsPath,
  buildUnfilteredLocationsPath,
  decorateImportOptions,
  decorateLocationBuckets,
  decorateStockDetail,
  decorateStockObject,
  describeStockError,
  fetchImportOptions,
  hasActiveStockFilters,
  hasPrewarehouseStockAccess,
  normalizeObjectsPage,
  normalizeStockFilters,
  nonLocationFilterKey,
  mergeUniqueStockObjects,
};

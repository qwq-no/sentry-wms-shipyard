const { formatQuantity } = require('./quantity');
const { formatBeijing } = require('./time');

const LIST_PAGE_SIZE = 50;
const IMPORT_PAGE_SIZE = 200;
const OBJECTS_PATH = '/shipyard/prewarehouse/in-stock-objects';
const LOCATIONS_PATH = '/shipyard/prewarehouse/in-stock-locations';
const OBJECT_TYPE_LABELS = {
  PALLET: '托盘',
  DRAWING: '无托盘图号',
  MANUAL: '无图号/无托盘物资',
};
const OBJECT_IDENTITY_LABELS = {
  PALLET: '托盘号',
  DRAWING: '图号',
  MANUAL: '物资名称',
};
const ENTRY_MODE_LABELS = {
  PALLET: '托盘整托',
  DRAWING: '图号登记',
  MANUAL: '无图号/无托盘物资',
};
const LINE_KIND_LABELS = {
  PALLET_ITEM: '托盘来源行',
  POOL_LINE: '同名货池来源行',
};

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

function joinedUniqueText(values) {
  const readable = uniqueTexts(values);
  return readable.length ? readable.join('、') : '—';
}

function decorateStockSources(values) {
  return (Array.isArray(values) ? values : [])
    .filter((source) => source && typeof source === 'object')
    .map((source) => {
      const importId = text(source.import_id);
      return {
        ...source,
        import_id: importId,
        import_id_text: optionalText(importId),
        source_file_name_text: optionalText(source.source_file_name),
        source_sheet_name_text: optionalText(source.source_sheet_name),
      };
    })
    .filter((source) => source.import_id);
}

function stockObjectIdentity(source, objectType) {
  if (objectType === 'PALLET') {
    return {
      label: OBJECT_IDENTITY_LABELS.PALLET,
      text: joinedUniqueText([
        text(source.pallet_no),
        ...(Array.isArray(source.pallet_nos) ? source.pallet_nos : []),
      ]),
    };
  }
  if (objectType === 'DRAWING') {
    return {
      label: OBJECT_IDENTITY_LABELS.DRAWING,
      text: joinedUniqueText([
        text(source.drawing_no),
        ...(Array.isArray(source.drawing_nos) ? source.drawing_nos : []),
      ]),
    };
  }
  if (objectType === 'MANUAL') {
    return {
      label: OBJECT_IDENTITY_LABELS.MANUAL,
      text: joinedUniqueText([
        text(source.item_name),
        ...(Array.isArray(source.item_names) ? source.item_names : []),
      ]),
    };
  }
  return { label: '对象标识', text: '—' };
}

function decorateStockObject(object) {
  const source = object || {};
  const objectType = text(source.object_type).toUpperCase();
  const identity = stockObjectIdentity(source, objectType);
  const storageLocations = uniqueTexts(source.actual_storage_locations);
  const itemNames = Array.isArray(source.item_names)
    ? uniqueTexts(source.item_names)
    : [];
  const specificationCount = Array.isArray(source.specifications)
    ? source.specifications.filter((spec) => spec && typeof spec === 'object').length
    : 0;
  const sources = decorateStockSources(source.sources);
  const importIds = uniqueTexts([
    ...(Array.isArray(source.import_ids) ? source.import_ids : []),
    ...sources.map((item) => item.import_id),
  ]);
  const sourceCount = importIds.length;
  const countText = optionalText(source.item_count);
  return {
    ...source,
    object_type_text: OBJECT_TYPE_LABELS[objectType] || '未知对象',
    object_identity_label: identity.label,
    object_identity_text: identity.text,
    ship_no_text: optionalText(source.ship_no),
    pallet_no_text: objectType === 'PALLET' ? identity.text : '—',
    drawing_no_text: objectType === 'DRAWING' ? identity.text : '—',
    item_name_text: objectType === 'MANUAL' ? identity.text : '—',
    actual_storage_locations: storageLocations,
    actual_storage_location_text: storageLocations.length
      ? storageLocations.join('、')
      : '未记录库位',
    location_missing: storageLocations.length === 0,
    item_names: itemNames,
    item_names_text: itemNamesText(itemNames),
    item_count_text: countText === '—' ? '—' : `${countText} 条`,
    specification_count: specificationCount,
    specification_count_text: `${specificationCount} 个`,
    sources,
    import_ids: importIds,
    source_count: sourceCount,
    source_count_text: `${sourceCount} 份`,
    delivery_note_nos: uniqueTexts(source.delivery_note_nos),
    delivery_note_nos_text: joinedUniqueText(source.delivery_note_nos),
    actual_quantity_total_text: formatQuantity(source.actual_quantity_total),
    received_by_text: optionalText(source.received_by),
    received_at_text: optionalText(formatBeijing(source.received_at)),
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
    const key = text(object?.object_id);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(object);
  }
  return result;
}

function mergeImportOption(options, importId, sourceFileName) {
  const id = text(importId);
  if (!id) return;
  const fileName = text(sourceFileName);
  const existing = options.get(id);
  if (!existing) {
    options.set(id, { import_id: id, source_file_name: fileName });
    return;
  }
  if (!existing.source_file_name && fileName) {
    existing.source_file_name = fileName;
  }
}

async function fetchImportOptions(loadPage, { pageSize = IMPORT_PAGE_SIZE } = {}) {
  const collected = new Map();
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
      if (!object || typeof object !== 'object') continue;
      const sources = (Array.isArray(object.sources) ? object.sources : [])
        .filter((source) => source && typeof source === 'object');
      const sourceNames = new Map();
      for (const source of sources) {
        const importId = text(source.import_id);
        const fileName = text(source.source_file_name);
        if (importId && fileName) sourceNames.set(importId, fileName);
      }
      for (const importId of Array.isArray(object.import_ids) ? object.import_ids : []) {
        const id = text(importId);
        mergeImportOption(collected, id, sourceNames.get(id));
      }
      for (const source of sources) {
        mergeImportOption(collected, source.import_id, source.source_file_name);
      }
    }
    if (!objects.length) break;
    offset += objects.length;
  }
  return Array.from(collected.values()).map((option) => {
    const label = option.source_file_name || option.import_id;
    return {
      import_id: option.import_id,
      source_file_name: label,
      label,
    };
  });
}

function materialSpecText(value) {
  return text(value) || '未填规格';
}

function decorateStockReceipt(receipt) {
  const source = receipt || {};
  const photos = (Array.isArray(source.label_photos) ? source.label_photos : [])
    .filter((photo) => photo && typeof photo === 'object')
    .map((photo) => ({
      ...photo,
      file_name_text: optionalText(photo.file_name),
    }));
  const mode = text(source.entry_mode);
  return {
    ...source,
    entry_mode_text: ENTRY_MODE_LABELS[mode] || optionalText(mode),
    delivery_note_no_text: optionalText(source.delivery_note_no),
    session_id_text: optionalText(source.session_id),
    reported_quantity_text: formatQuantity(source.reported_quantity),
    actual_quantity_text: formatQuantity(source.actual_quantity),
    actual_storage_location_text: locationLabel(source.actual_storage_location),
    recorded_by_text: optionalText(source.recorded_by),
    recorded_at_text: optionalText(formatBeijing(source.recorded_at)),
    source_snapshot_count_text: optionalText(source.source_snapshot_count),
    label_photos: photos,
    photo_count: photos.length,
    photo_count_text: `${photos.length} 张`,
  };
}

function decorateStockSpecification(specification) {
  const source = specification || {};
  const receipts = (Array.isArray(source.receipts) ? source.receipts : [])
    .filter((receipt) => receipt && typeof receipt === 'object')
    .map(decorateStockReceipt);
  return {
    ...source,
    material_spec_text: materialSpecText(source.material_spec),
    actual_quantity_text: formatQuantity(source.actual_quantity),
    outbound_quantity_text: formatQuantity(source.outbound_quantity),
    remaining_quantity_text: formatQuantity(source.remaining_quantity),
    receipt_count: receipts.length,
    receipt_count_text: `${receipts.length} 次`,
    receipts,
  };
}

function decorateStockSourceItem(item) {
  const source = item || {};
  const decorated = {
    ...source,
    material_spec_text: materialSpecText(source.material_spec),
    line_kind_text: LINE_KIND_LABELS[text(source.line_kind)] || optionalText(source.line_kind),
    source_row_no_text: optionalText(source.source_row_no),
    pallet_no_text: optionalText(source.pallet_no),
    drawing_no_text: optionalText(source.drawing_no),
    item_name_text: optionalText(source.item_name),
    pallet_description_text: optionalText(source.pallet_description),
    unit_text: optionalText(source.unit),
    listed_quantity_text: formatQuantity(source.listed_quantity),
    delivery_note_no_text: optionalText(source.delivery_note_no),
    import_id_text: optionalText(source.import_id),
    source_file_name_text: optionalText(source.source_file_name),
    source_sheet_name_text: optionalText(source.source_sheet_name),
  };
  delete decorated.actual_quantity;
  delete decorated.actual_quantity_text;
  return decorated;
}

function decorateStockDetail(payload) {
  const object = payload?.object;
  if (!object || typeof object !== 'object') return null;
  const items = (Array.isArray(payload?.items) ? payload.items : [])
    .filter((item) => item && typeof item === 'object');
  const specifications = (Array.isArray(payload?.specifications)
    ? payload.specifications
    : (Array.isArray(object.specifications) ? object.specifications : []))
    .filter((specification) => specification && typeof specification === 'object');
  const sources = Array.isArray(payload?.sources)
    ? payload.sources
    : (Array.isArray(object.sources) ? object.sources : []);
  const names = Array.isArray(object.item_names)
    ? object.item_names
    : items.map((item) => item.item_name);
  return {
    object: decorateStockObject({ ...object, item_names: names }),
    specifications: specifications.map(decorateStockSpecification),
    items: items.map(decorateStockSourceItem),
    sources: decorateStockSources(sources),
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

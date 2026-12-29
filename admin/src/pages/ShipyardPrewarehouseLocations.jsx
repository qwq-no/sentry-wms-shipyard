import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import MultiSelectFilter from '../components/MultiSelectFilter.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import PrewarehouseLabelPhotoViewer from '../components/PrewarehouseLabelPhotoViewer.jsx';
import StockMoveModal from '../components/StockMoveModal.jsx';
import {
  formatQuantity,
  normalizeCsvQuantityColumns,
  readBlobText,
} from '../utils/shipyardDisplay.js';
import { canMoveInStock, canReadInStock } from '../utils/shipyardStockMoves.js';
import { useWarehouse } from '../warehouse.jsx';

const LIST_PAGE_SIZE = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUMN_TEXT_FIELDS = [
  { key: 'shipNo', param: 'ship_no', max: 255 },
  { key: 'palletNo', param: 'pallet_no', max: 128 },
  { key: 'drawingNo', param: 'drawing_no', max: 255 },
  { key: 'itemName', param: 'item_name', max: 500 },
  { key: 'materialSpec', param: 'material_spec', max: 500 },
];
const OBJECT_TYPE_VALUES = ['PALLET', 'DRAWING', 'MANUAL'];
const STOCK_STATUS_VALUES = ['IN_STOCK', 'PARTIAL_OUT', 'OUTBOUND'];
const ENUM_FILTER_FIELDS = [
  { key: 'objectTypes', param: 'object_type', values: OBJECT_TYPE_VALUES },
  { key: 'stockStatuses', param: 'stock_status', values: STOCK_STATUS_VALUES },
];
const ARRAY_FILTER_FIELDS = [
  { key: 'locations', param: 'actual_storage_location' },
  { key: 'deliveryNotes', param: 'delivery_note_no' },
  { key: 'importIds', param: 'import_id' },
];
const IN_STOCK_EXPORT_QUANTITY_COLUMNS = [8, 9, 10, 11];
const DEFAULT_EXPORT_FILENAME = 'prewarehouse-in-stock.csv';

function uniqueStrings(values, transform = (value) => value) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    const normalized = transform(String(value).trim());
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function parseInStockSearch(searchParams) {
  const rawHasPallet = searchParams.get('has_pallet');
  const textValues = {};
  for (const field of COLUMN_TEXT_FIELDS) {
    textValues[field.key] = uniqueStrings(
      searchParams.getAll(field.param)
        .map((value) => value.trim())
        .filter((value) => value && value.length <= field.max),
    );
  }
  const enumValues = {};
  for (const field of ENUM_FILTER_FIELDS) {
    enumValues[field.key] = uniqueStrings(
      searchParams.getAll(field.param)
        .map((value) => value.trim())
        .filter((value) => field.values.includes(value)),
    );
  }
  return {
    filters: {
      q: (searchParams.get('q') || '').trim(),
      locations: uniqueStrings(searchParams.getAll('actual_storage_location')),
      locationMissing: searchParams.get('location_missing') === 'true',
      deliveryNotes: uniqueStrings(searchParams.getAll('delivery_note_no')),
      importIds: uniqueStrings(
        searchParams.getAll('import_id').filter((value) => UUID_RE.test(value.trim())),
        (value) => value.toLowerCase(),
      ),
      hasPallet: rawHasPallet === 'true'
        ? true
        : rawHasPallet === 'false' ? false : null,
      ...textValues,
      ...enumValues,
    },
  };
}

function filtersToSearchParams(filters) {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.locationMissing) params.set('location_missing', 'true');
  if (filters.hasPallet !== null) {
    params.set('has_pallet', String(filters.hasPallet));
  }
  for (const field of COLUMN_TEXT_FIELDS) {
    for (const value of filters[field.key] || []) params.append(field.param, value);
  }
  for (const field of ENUM_FILTER_FIELDS) {
    for (const value of filters[field.key] || []) params.append(field.param, value);
  }
  for (const field of ARRAY_FILTER_FIELDS) {
    for (const value of filters[field.key] || []) params.append(field.param, value);
  }
  return params;
}

function hasActiveFilters(filters) {
  return Boolean(
    filters.q
    || filters.locations.length > 0
    || filters.locationMissing
    || filters.deliveryNotes.length > 0
    || filters.importIds.length > 0
    || filters.hasPallet !== null
    || COLUMN_TEXT_FIELDS.some((field) => (filters[field.key] || []).length > 0)
    || ENUM_FILTER_FIELDS.some((field) => (filters[field.key] || []).length > 0),
  );
}

function objectsQuery(warehouseId, filters, offset) {
  const params = new URLSearchParams({
    warehouse_id: String(warehouseId),
    limit: String(LIST_PAGE_SIZE),
    offset: String(offset),
  });
  const filterParams = filtersToSearchParams(filters);
  for (const [key, value] of filterParams.entries()) params.append(key, value);
  return `/shipyard/prewarehouse/in-stock-objects?${params.toString()}`;
}

function locationSummaryQuery(warehouseId, filters) {
  const params = new URLSearchParams({ warehouse_id: String(warehouseId) });
  for (const [key, value] of filtersToSearchParams(filters).entries()) params.append(key, value);
  return `/shipyard/prewarehouse/in-stock-locations?${params.toString()}`;
}

function exportQuery(warehouseId, filters) {
  const params = new URLSearchParams({ warehouse_id: String(warehouseId) });
  for (const [key, value] of filtersToSearchParams(filters).entries()) {
    params.append(key, value);
  }
  return `/shipyard/prewarehouse/in-stock-objects/export?${params.toString()}`;
}

function safeCsvFilename(raw) {
  let name = String(raw || '').split(/[\\/]/).pop() || '';
  name = Array.from(name)
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');
  name = name.replace(/[<>:"|?*]/g, '').trim();
  if (!name || name === '.' || name === '..' || !/\.csv$/i.test(name)) return '';
  return name;
}

function exportFilename(response) {
  const header = typeof response?.headers?.get === 'function'
    ? response.headers.get('Content-Disposition')
    : '';
  if (!header) return DEFAULT_EXPORT_FILENAME;

  const extended = /(?:^|;)\s*filename\*\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(header);
  if (extended) {
    const raw = String(extended[1] ?? extended[2] ?? '').trim().replace(/^[^']*'[^']*'/, '');
    let decoded = '';
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = '';
    }
    const safe = safeCsvFilename(decoded);
    if (safe) return safe;
  }

  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]*))/i.exec(header);
  if (plain) {
    const raw = plain[1] !== undefined
      ? plain[1].replace(/\\(.)/g, '$1')
      : plain[2].trim();
    const safe = safeCsvFilename(raw);
    if (safe) return safe;
  }
  return DEFAULT_EXPORT_FILENAME;
}

function triggerCsvDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  let link = null;
  try {
    link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
  } finally {
    if (link) link.remove();
    URL.revokeObjectURL(url);
  }
}

function inStockFilterOptionsQuery(warehouseId) {
  return `/shipyard/prewarehouse/in-stock-objects/filter-options?warehouse_id=${encodeURIComponent(warehouseId)}`;
}

function formatDateTime(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function textOrDash(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function itemNamesText(value) {
  if (!Array.isArray(value)) return '—';
  const names = value
    .filter((name) => name !== null && name !== undefined && String(name).trim() !== '')
    .map(String);
  return names.length > 0 ? names.join('、') : '—';
}

function objectLocations(object) {
  return uniqueStrings(
    (Array.isArray(object?.actual_storage_locations) ? object.actual_storage_locations : [])
      .filter((value) => value !== null && value !== undefined && String(value).trim() !== ''),
  );
}

function objectLocationsText(object, t) {
  const locations = objectLocations(object);
  return locations.length > 0
    ? locations.join('、')
    : t('shipyardPrewarehouse.locations.unrecordedLocation');
}

function locationListText(locations, t) {
  const values = uniqueStrings(
    (Array.isArray(locations) ? locations : [])
      .filter((value) => value !== null && value !== undefined && String(value).trim() !== ''),
  );
  return values.length > 0
    ? values.join('、')
    : t('shipyardPrewarehouse.locations.unrecordedLocation');
}

function objectIdentityText(object) {
  const kinds = {
    PALLET: [object?.pallet_no, object?.pallet_nos],
    DRAWING: [object?.drawing_no, object?.drawing_nos],
    MANUAL: [object?.item_name, object?.item_names],
  };
  const [primary, many] = kinds[String(object?.object_type || '').toUpperCase()] || [];
  const manyValues = Array.isArray(many)
    ? many.filter((value) => value !== null && value !== undefined && String(value).trim() !== '')
    : [];
  const values = uniqueStrings([
    ...(primary === null || primary === undefined || String(primary).trim() === ''
      ? []
      : [primary]),
    ...manyValues,
  ]);
  return values.length > 0 ? values.join('、') : '—';
}

function objectTypeText(object, t) {
  if (!object?.object_type) return '—';
  return t(`shipyardPrewarehouse.locations.detail.objectTypes.${object.object_type}`, {
    defaultValue: String(object.object_type),
  });
}

function deliveryNotesText(object) {
  if (!Array.isArray(object?.delivery_note_nos) || object.delivery_note_nos.length === 0) {
    return '—';
  }
  return uniqueStrings(object.delivery_note_nos).join('、') || '—';
}

function materialSpecText(value, t) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return t('shipyardPrewarehouse.locations.detail.emptySpec');
  }
  return String(value);
}

function entryModeText(mode, t) {
  if (!mode) return '—';
  return t(`shipyardPrewarehouse.locations.detail.entryModes.${mode}`, {
    defaultValue: String(mode),
  });
}

function stockStatusText(status, t) {
  if (!status) return '—';
  return t(`shipyardPrewarehouse.locations.stockStatuses.${status}`, {
    defaultValue: String(status),
  });
}

function stockRatioText(remaining, actual) {
  return `${formatQuantity(remaining)}/${formatQuantity(actual)}`;
}

function materialSpecSummaryText(object, t) {
  const specs = Array.isArray(object?.specifications)
    ? object.specifications.filter((spec) => spec && typeof spec === 'object')
    : [];
  if (specs.length === 0) {
    const declared = Number(object?.specification_count);
    return Number.isSafeInteger(declared) && declared > 0
      ? t('shipyardPrewarehouse.locations.detail.specificationCount', { count: declared })
      : t('shipyardPrewarehouse.locations.detail.noSpecification');
  }
  return uniqueStrings(specs.map((spec) => materialSpecText(spec?.material_spec, t))).join('、');
}

function inStockFilterFieldLabel(t, key) {
  const paths = {
    shipNo: 'filters.columns.shipNo',
    palletNo: 'filters.columns.palletNo',
    drawingNo: 'filters.columns.drawingNo',
    itemName: 'filters.columns.itemName',
    materialSpec: 'filters.columns.materialSpec',
    objectTypes: 'filters.columns.objectType',
    stockStatuses: 'filters.columns.stockStatus',
    deliveryNotes: 'list.columns.deliveryNotes',
    importIds: 'list.columns.importId',
    locations: 'list.columns.actualLocation',
  };
  return t(`shipyardPrewarehouse.locations.${paths[key] || key}`);
}

function inStockFilterValueLabel(t, key, value) {
  if (key === 'objectTypes') {
    return t(`shipyardPrewarehouse.locations.detail.objectTypes.${value}`, { defaultValue: String(value) });
  }
  if (key === 'stockStatuses') {
    return t(`shipyardPrewarehouse.locations.stockStatuses.${value}`, { defaultValue: String(value) });
  }
  return String(value);
}

function DetailField({ label, value, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}

function MoveHistorySection({ object, t }) {
  const moves = Array.isArray(object?.storage_moves) ? object.storage_moves : [];
  return (
    <section
      className="prewarehouse-detail-section"
      data-testid="prewarehouse-instock-move-history"
    >
      <h3>
        {t('shipyardPrewarehouse.locations.move.historyTitle', { count: moves.length })}
      </h3>
      {moves.length === 0 ? (
        <div
          className="prewarehouse-muted"
          data-testid="prewarehouse-instock-move-history-empty"
        >
          {t('shipyardPrewarehouse.locations.move.historyEmpty')}
        </div>
      ) : (
        <ol className="prewarehouse-instock-move-list">
          {moves.map((move, index) => (
            <li
              key={move?.move_id || `${move?.moved_at || 'move'}:${index}`}
              className="prewarehouse-instock-move-row"
              data-testid="prewarehouse-instock-move-row"
            >
              <div className="prewarehouse-instock-move-field">
                <span className="detail-label">
                  {t('shipyardPrewarehouse.locations.move.fields.time')}
                </span>
                <span>{formatDateTime(move?.moved_at)}</span>
              </div>
              <div className="prewarehouse-instock-move-field">
                <span className="detail-label">
                  {t('shipyardPrewarehouse.locations.move.fields.operator')}
                </span>
                <span>{textOrDash(move?.moved_by)}</span>
              </div>
              <div className="prewarehouse-instock-move-field prewarehouse-instock-move-route">
                <span className="detail-label">
                  {t('shipyardPrewarehouse.locations.move.fields.route')}
                </span>
                <span>
                  {locationListText(move?.from_locations, t)}
                  {' → '}
                  {textOrDash(move?.to_location)}
                </span>
              </div>
              <div className="prewarehouse-instock-move-field">
                <span className="detail-label">
                  {t('shipyardPrewarehouse.locations.move.fields.note')}
                </span>
                <span>{textOrDash(move?.note)}</span>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function InStockDetailContent({ detail, t }) {
  const detailObject = detail?.object || null;
  if (!detailObject) return null;
  const detailSources = Array.isArray(detail?.sources) ? detail.sources : [];
  const detailItems = Array.isArray(detail?.items) ? detail.items : [];
  const specifications = Array.isArray(detail?.specifications) ? detail.specifications : [];
  const objectType = String(detailObject.object_type || '').toUpperCase();
  const sourceRowLabel = (item) => [
    textOrDash(item.source_file_name),
    textOrDash(item.source_sheet_name),
    t('shipyardPrewarehouse.locations.detail.sourceRow', {
      row: textOrDash(item.source_row_no),
    }),
  ].join(' / ');
  return (
    <>
      <section className="prewarehouse-detail-section">
        <h3>{t('shipyardPrewarehouse.locations.detail.objectTitle')}</h3>
        <div className="prewarehouse-detail-grid">
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.shipNo')}
            value={textOrDash(detailObject.ship_no)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.objectType')}
            value={objectTypeText(detailObject, t)}
          />
          {objectType === 'PALLET' && (
            <DetailField
              label={t('shipyardPrewarehouse.locations.detail.fields.palletNo')}
              value={objectIdentityText(detailObject)}
              mono
            />
          )}
          {objectType === 'DRAWING' && (
            <DetailField
              label={t('shipyardPrewarehouse.locations.detail.fields.drawingNo')}
              value={objectIdentityText(detailObject)}
              mono
            />
          )}
          {objectType === 'MANUAL' && (
            <DetailField
              label={t('shipyardPrewarehouse.locations.detail.fields.itemName')}
              value={objectIdentityText(detailObject)}
            />
          )}
          {!['PALLET', 'DRAWING', 'MANUAL'].includes(objectType) && (
            <DetailField
              label={t('shipyardPrewarehouse.locations.detail.fields.identity')}
              value={objectIdentityText(detailObject)}
              mono
            />
          )}
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.actualLocation')}
            value={objectLocationsText(detailObject, t)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.deliveryNotes')}
            value={deliveryNotesText(detailObject)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.itemNames')}
            value={itemNamesText(detailObject.item_names)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.itemCount')}
            value={detailObject.item_count ?? '—'}
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.actualTotal')}
            value={formatQuantity(detailObject.actual_quantity_total)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.outboundTotal')}
            value={formatQuantity(detailObject.outbound_quantity_total)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.remainingTotal')}
            value={formatQuantity(detailObject.remaining_quantity_total)}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.stockRatio')}
            value={stockRatioText(
              detailObject.remaining_quantity_total,
              detailObject.actual_quantity_total,
            )}
            mono
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.stockStatus')}
            value={stockStatusText(detailObject.stock_status, t)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.receivedBy')}
            value={textOrDash(detailObject.received_by)}
          />
          <DetailField
            label={t('shipyardPrewarehouse.locations.detail.fields.receivedAt')}
            value={formatDateTime(detailObject.received_at)}
          />
        </div>
      </section>

      <MoveHistorySection object={detailObject} t={t} />

      <section
        className="prewarehouse-detail-section"
        data-testid="prewarehouse-instock-specifications"
      >
        <h3>
          {t('shipyardPrewarehouse.locations.detail.specificationsTitle', {
            count: specifications.length,
          })}
        </h3>
        {specifications.length === 0 ? (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.locations.detail.specificationsEmpty')}
          </div>
        ) : specifications.map((specification, index) => {
          const receipts = Array.isArray(specification?.receipts)
            ? specification.receipts
            : [];
          const specKey = `${detailObject.object_id}:${specification?.material_spec ?? '__empty__'}:${index}`;
          return (
            <article
              key={specKey}
              className="prewarehouse-counting-object prewarehouse-instock-spec"
              data-testid="prewarehouse-instock-specification"
            >
              <div className="prewarehouse-counting-object-head">
                <div className="prewarehouse-counting-object-title">
                  <span className="prewarehouse-counting-object-kind">
                    {t('shipyardPrewarehouse.locations.detail.specificationLabel')}
                  </span>
                  <strong>{materialSpecText(specification?.material_spec, t)}</strong>
                </div>
              </div>
              <div className="prewarehouse-detail-grid prewarehouse-instock-spec-summary">
                <DetailField
                  label={t('shipyardPrewarehouse.locations.detail.fields.actualQuantity')}
                  value={formatQuantity(specification?.actual_quantity)}
                  mono
                />
                <DetailField
                  label={t('shipyardPrewarehouse.locations.detail.fields.outboundQuantity')}
                  value={formatQuantity(specification?.outbound_quantity)}
                  mono
                />
                <DetailField
                  label={t('shipyardPrewarehouse.locations.detail.fields.remainingQuantity')}
                  value={formatQuantity(specification?.remaining_quantity)}
                  mono
                />
                <DetailField
                  label={t('shipyardPrewarehouse.locations.detail.fields.stockRatio')}
                  value={stockRatioText(
                    specification?.remaining_quantity,
                    specification?.actual_quantity,
                  )}
                  mono
                />
                <DetailField
                  label={t('shipyardPrewarehouse.locations.detail.fields.stockStatus')}
                  value={stockStatusText(specification?.stock_status, t)}
                />
              </div>
              {receipts.length === 0 ? (
                <div className="prewarehouse-muted">
                  {t('shipyardPrewarehouse.locations.detail.receiptsEmpty')}
                </div>
              ) : receipts.map((receipt, receiptIndex) => {
                const receiptId = receipt?.receipt_id || '';
                const photoKey = `instock-receipt-photos:${specKey}:${receiptId || receiptIndex}`;
                return (
                  <div
                    key={receiptId || `receipt:${receiptIndex}`}
                    className="prewarehouse-instock-receipt"
                    data-testid="prewarehouse-instock-receipt"
                  >
                    <div className="prewarehouse-instock-receipt-head">
                      <strong>
                        {t('shipyardPrewarehouse.locations.detail.receiptHeading', {
                          index: receiptIndex + 1,
                        })}
                      </strong>
                      <span className="mono">{textOrDash(receiptId)}</span>
                    </div>
                    <div className="prewarehouse-detail-grid prewarehouse-instock-receipt-grid">
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.eventId')}
                        value={textOrDash(receipt?.event_id)}
                        mono
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.entryMode')}
                        value={entryModeText(receipt?.entry_mode, t)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.deliveryNoteNo')}
                        value={textOrDash(receipt?.delivery_note_no)}
                        mono
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.originalReceiptLocation')}
                        value={textOrDash(receipt?.actual_storage_location)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.actualQuantity')}
                        value={formatQuantity(receipt?.actual_quantity)}
                        mono
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.reportedQuantity')}
                        value={formatQuantity(receipt?.reported_quantity)}
                        mono
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.recordedBy')}
                        value={textOrDash(receipt?.recorded_by)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.recordedAt')}
                        value={formatDateTime(receipt?.recorded_at)}
                      />
                      <DetailField
                        label={t('shipyardPrewarehouse.locations.detail.fields.sourceSnapshotCount')}
                        value={textOrDash(receipt?.source_snapshot_count)}
                        mono
                      />
                    </div>
                    <PrewarehouseLabelPhotoViewer
                      key={photoKey}
                      photos={receipt?.label_photos}
                      contextKey={photoKey}
                    />
                  </div>
                );
              })}
            </article>
          );
        })}
      </section>

      <section className="prewarehouse-detail-section">
        <h3>{t('shipyardPrewarehouse.locations.detail.sourceTitle')}</h3>
        {detailSources.length > 0 ? (
          <div
            className="prewarehouse-instock-source-list"
            data-testid="prewarehouse-instock-source-list"
          >
            {detailSources.map((source, index) => (
              <div
                className="prewarehouse-instock-source-row"
                key={source?.import_id || `source-${index}`}
              >
                <span>{textOrDash(source?.source_file_name)}</span>
                <span className="prewarehouse-instock-source-sheet">
                  {textOrDash(source?.source_sheet_name)}
                </span>
                <span className="prewarehouse-instock-source-sheet mono">
                  {textOrDash(source?.import_id)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.locations.detail.sourceEmpty')}
          </div>
        )}
      </section>

      <section className="prewarehouse-detail-section">
        <h3>{t('shipyardPrewarehouse.locations.detail.itemsTitle')}</h3>
        {detailItems.length === 0 ? (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.locations.detail.itemsEmpty')}
          </div>
        ) : (
          <div className="shipyard-table-wrap">
            <table
              className="prewarehouse-instock-items-table prewarehouse-instock-source-table"
              data-testid="prewarehouse-instock-count-items-table"
            >
              <thead>
                <tr>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.itemName')}</th>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.drawingNo')}</th>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.materialSpec')}</th>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.originalDescription')}</th>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.unit')}</th>
                  <th className="prewarehouse-num">
                    {t('shipyardPrewarehouse.locations.detail.columns.listedQuantity')}
                  </th>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.deliveryNote')}</th>
                  <th>{t('shipyardPrewarehouse.locations.detail.columns.source')}</th>
                </tr>
              </thead>
              <tbody>
                {detailItems.map((item, index) => (
                  <tr
                    key={`${item.line_kind || 'line'}:${item.line_id || item.snapshot_id || index}`}
                    data-testid="prewarehouse-instock-source-row"
                  >
                    <td>{textOrDash(item.item_name)}</td>
                    <td className="mono">{textOrDash(item.drawing_no)}</td>
                    <td>{materialSpecText(item.material_spec, t)}</td>
                    <td>{textOrDash(item.pallet_description)}</td>
                    <td>{textOrDash(item.unit)}</td>
                    <td className="mono prewarehouse-num">
                      {formatQuantity(item.listed_quantity)}
                    </td>
                    <td className="mono">{textOrDash(item.delivery_note_no)}</td>
                    <td>{sourceRowLabel(item)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function InStockContent({ warehouseId }) {
  const { t } = useTranslation();
  const { user } = useAuth() || {};
  const [searchParams, setSearchParams] = useSearchParams();
  const { filters } = parseInStockSearch(searchParams);
  const filterSignature = filtersToSearchParams(filters).toString();
  const [paging, setPaging] = useState(() => ({ filterSignature, offset: 0 }));
  const offset = paging.filterSignature === filterSignature ? paging.offset : 0;
  const listEndpoint = objectsQuery(warehouseId, filters, offset);
  const summaryEndpoint = locationSummaryQuery(warehouseId, filters);
  const filterOptionsEndpoint = inStockFilterOptionsQuery(warehouseId);

  const [listState, setListState] = useState({ loading: true, error: '', objects: [], total: 0 });
  const [summaryState, setSummaryState] = useState({ loading: true, error: '', locations: [] });
  const [filterOptionsState, setFilterOptionsState] = useState({
    status: 'loading',
    error: '',
    ship_no: [], pallet_no: [], drawing_no: [], item_name: [], material_spec: [],
    object_type: OBJECT_TYPE_VALUES, stock_status: STOCK_STATUS_VALUES,
    delivery_note_no: [], import_id: [], actual_storage_location: [],
  });
  const [reloadTick, setReloadTick] = useState(0);
  const [detailState, setDetailState] = useState(null);
  const [moveTarget, setMoveTarget] = useState(null);
  const [moveBlocked, setMoveBlocked] = useState(false);
  const [moveNotice, setMoveNotice] = useState(null);
  const [exportState, setExportState] = useState({ kind: 'idle', message: '' });
  const detailRequestRef = useRef(0);
  const exportSeqRef = useRef(0);
  const exportControllerRef = useRef(null);
  const exportBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const canMove = canMoveInStock(user) && !moveBlocked;
  const readable = canReadInStock(user);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportSeqRef.current += 1;
      if (exportControllerRef.current) exportControllerRef.current.abort();
      exportControllerRef.current = null;
      exportBusyRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setListState({ loading: true, error: '', objects: [], total: 0 });
      try {
        const response = await api.get(listEndpoint);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data) {
          setListState({
            loading: false,
            error: t(response.status === 422
              ? 'shipyardPrewarehouse.locations.list.invalidFilter'
              : 'shipyardPrewarehouse.locations.list.loadError'),
            objects: [],
            total: 0,
          });
          return;
        }
        const parsedTotal = Number(data.total);
        setListState({
          loading: false,
          error: '',
          objects: Array.isArray(data.objects) ? data.objects : [],
          total: Number.isSafeInteger(parsedTotal) && parsedTotal >= 0 ? parsedTotal : 0,
        });
      } catch {
        if (!cancelled) {
          setListState({
            loading: false,
            error: t('shipyardPrewarehouse.locations.list.loadError'),
            objects: [],
            total: 0,
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [listEndpoint, reloadTick, t]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setSummaryState({ loading: true, error: '', locations: [] });
      try {
        const response = await api.get(summaryEndpoint);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data) {
          setSummaryState({
            loading: false,
            error: t(response.status === 422
              ? 'shipyardPrewarehouse.locations.summary.invalidFilter'
              : 'shipyardPrewarehouse.locations.summary.loadError'),
            locations: [],
          });
          return;
        }
        setSummaryState({
          loading: false,
          error: '',
          locations: Array.isArray(data.locations) ? data.locations : [],
        });
      } catch {
        if (!cancelled) {
          setSummaryState({
            loading: false,
            error: t('shipyardPrewarehouse.locations.summary.loadError'),
            locations: [],
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [summaryEndpoint, reloadTick, t]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setFilterOptionsState((previous) => ({ ...previous, status: 'loading', error: '' }));
      try {
        const response = await api.get(filterOptionsEndpoint);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data) {
          setFilterOptionsState((previous) => ({
            ...previous,
            status: 'error',
            error: t('shipyardPrewarehouse.locations.filters.optionsLoadError'),
          }));
          return;
        }
        const strings = (value) => (Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []);
        const objectTypes = strings(data.object_type);
        const stockStatuses = strings(data.stock_status);
        setFilterOptionsState({
          status: 'success',
          error: '',
          ship_no: strings(data.ship_no),
          pallet_no: strings(data.pallet_no),
          drawing_no: strings(data.drawing_no),
          item_name: strings(data.item_name),
          material_spec: strings(data.material_spec),
          object_type: objectTypes.length > 0 ? objectTypes : OBJECT_TYPE_VALUES,
          stock_status: stockStatuses.length > 0 ? stockStatuses : STOCK_STATUS_VALUES,
          delivery_note_no: strings(data.delivery_note_no),
          import_id: strings(data.import_id),
          actual_storage_location: strings(data.actual_storage_location),
        });
      } catch {
        if (!cancelled) {
          setFilterOptionsState((previous) => ({
            ...previous,
            status: 'error',
            error: t('shipyardPrewarehouse.locations.filters.optionsLoadError'),
          }));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [filterOptionsEndpoint, reloadTick, t]);

  // A URL/filter change makes any in-flight or open detail response stale.
  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      detailRequestRef.current += 1;
      setDetailState(null);
    });
    return () => {
      cancelled = true;
    };
  }, [listEndpoint]);

  function commitFilters(nextFilters) {
    const params = filtersToSearchParams(nextFilters);
    const nextSignature = params.toString();
    if (nextSignature !== filterSignature) {
      setPaging({ filterSignature: nextSignature, offset: 0 });
    }
    setSearchParams(params);
  }

  function clearAllFilters() {
    setPaging({ filterSignature: '', offset: 0 });
    setSearchParams(new URLSearchParams());
  }

  function toggleArrayFilter(key, value) {
    const current = Array.isArray(filters[key]) ? filters[key] : [];
    const next = current.includes(value)
      ? current.filter((item) => item !== value)
      : [...current, value].sort((a, b) => String(a).localeCompare(String(b)));
    commitFilters({ ...filters, [key]: next });
  }

  function toggleLocation(location) {
    if (location === null) {
      commitFilters({ ...filters, locationMissing: !filters.locationMissing });
      return;
    }
    toggleArrayFilter('locations', location);
  }

  function removeActiveChip(chip) {
    if (chip.key === 'locationMissing') {
      commitFilters({ ...filters, locationMissing: false });
    } else if (chip.key === 'hasPallet') {
      commitFilters({ ...filters, hasPallet: null });
    } else if (chip.key === 'q') {
      commitFilters({ ...filters, q: '' });
    } else if (Array.isArray(filters[chip.key])) {
      toggleArrayFilter(chip.key, chip.value);
    }
  }

  function changeHasPallet(event) {
    const value = event.target.value;
    commitFilters({
      ...filters,
      hasPallet: value === 'true' ? true : value === 'false' ? false : null,
    });
  }

  async function downloadInStockCsv() {
    if (exportBusyRef.current) return;
    const seq = exportSeqRef.current + 1;
    const controller = new AbortController();
    exportSeqRef.current = seq;
    exportControllerRef.current = controller;
    exportBusyRef.current = true;
    const isCurrent = () => (
      exportSeqRef.current === seq
      && exportControllerRef.current === controller
      && mountedRef.current
    );
    setExportState({
      kind: 'loading',
      message: t('shipyardPrewarehouse.locations.filters.export.busy'),
    });
    try {
      const response = await api.get(exportQuery(warehouseId, filters), {
        signal: controller.signal,
        cache: 'no-store',
        silentPermissionDenied: true,
        skipAuthRedirect: true,
      });
      if (!isCurrent()) return;
      if (!response) {
        setExportState({
          kind: 'error',
          message: t('shipyardPrewarehouse.locations.filters.export.errors.unauthorized'),
        });
        return;
      }
      if (!response.ok) {
        const errorKey = response.status === 401
          ? 'unauthorized'
          : response.status === 403
            ? 'forbidden'
            : response.status === 409
              ? 'conflict'
              : response.status === 422
                ? 'invalid'
                : response.status >= 500 ? 'server' : 'failed';
        setExportState({
          kind: 'error',
          message: t(`shipyardPrewarehouse.locations.filters.export.errors.${errorKey}`),
        });
        return;
      }
      const blob = await response.blob();
      if (!isCurrent()) return;
      let downloadBlob = blob;
      try {
        const text = await readBlobText(blob);
        const normalized = normalizeCsvQuantityColumns(text, IN_STOCK_EXPORT_QUANTITY_COLUMNS);
        if (normalized !== text) {
          downloadBlob = new Blob([normalized], {
            type: blob.type || 'text/csv; charset=utf-8',
          });
        }
      } catch {
        // Keep the original export if it cannot be read as text.
      }
      if (!isCurrent()) return;
      const filename = exportFilename(response);
      triggerCsvDownload(downloadBlob, filename);
      setExportState({
        kind: 'success',
        message: t('shipyardPrewarehouse.locations.filters.export.success', { filename }),
      });
    } catch {
      if (!isCurrent()) return;
      setExportState({
        kind: 'error',
        message: t('shipyardPrewarehouse.locations.filters.export.errors.network'),
      });
    } finally {
      if (exportSeqRef.current === seq && exportControllerRef.current === controller) {
        exportBusyRef.current = false;
        exportControllerRef.current = null;
      }
    }
  }

  function changePage(page) {
    setPaging({
      filterSignature,
      offset: Math.max(0, page - 1) * LIST_PAGE_SIZE,
    });
  }

  function refreshAll() {
    setPaging({ filterSignature, offset: 0 });
    setReloadTick((value) => value + 1);
  }

  async function openDetail(objectId) {
    const requestId = detailRequestRef.current + 1;
    detailRequestRef.current = requestId;
    setDetailState({
      objectId, endpoint: listEndpoint, loading: true, data: null, error: '',
    });
    try {
      const response = await api.get(
        `/shipyard/prewarehouse/in-stock-objects/${encodeURIComponent(objectId)}`,
      );
      const data = await response.json().catch(() => null);
      if (detailRequestRef.current !== requestId) return;
      if (!response.ok || !data || !data.object) {
        setDetailState({
          objectId,
          endpoint: listEndpoint,
          loading: false,
          data: null,
          error: t('shipyardPrewarehouse.locations.detail.loadError'),
        });
        return;
      }
      setDetailState({
        objectId, endpoint: listEndpoint, loading: false, data, error: '',
      });
    } catch {
      if (detailRequestRef.current === requestId) {
        setDetailState({
          objectId,
          endpoint: listEndpoint,
          loading: false,
          data: null,
          error: t('shipyardPrewarehouse.locations.detail.loadError'),
        });
      }
    }
  }

  function closeDetail() {
    detailRequestRef.current += 1;
    setDetailState(null);
  }

  function openMoveFromRow(row) {
    if (!canMove || !row?.object_id) return;
    setMoveTarget({
      object: row,
      specifications: Array.isArray(row.specifications) ? row.specifications : [],
    });
  }

  const columns = [
    {
      key: 'ship_no',
      label: t('shipyardPrewarehouse.locations.list.columns.shipNo'),
      render: (row) => (
        <span className="mono prewarehouse-cell-ellipsis" title={textOrDash(row.ship_no)}>
          {textOrDash(row.ship_no)}
        </span>
      ),
    },
    {
      key: 'object_identity',
      label: t('shipyardPrewarehouse.locations.list.columns.identity'),
      render: (row) => (
        <span className="prewarehouse-cell-ellipsis" title={`${objectTypeText(row, t)} · ${objectIdentityText(row)}`}>
          <span className="prewarehouse-instock-type-note">{objectTypeText(row, t)}</span>
          {objectIdentityText(row)}
        </span>
      ),
    },
    {
      key: 'item_names',
      label: t('shipyardPrewarehouse.locations.list.columns.itemNames'),
      render: (row) => (
        <span className="prewarehouse-cell-ellipsis" title={itemNamesText(row.item_names)}>
          {itemNamesText(row.item_names)}
        </span>
      ),
    },
    {
      key: 'material_spec',
      label: t('shipyardPrewarehouse.locations.list.columns.specifications'),
      render: (row) => {
        const text = materialSpecSummaryText(row, t);
        return (
          <span className="prewarehouse-cell-ellipsis" title={text}>{text}</span>
        );
      },
    },
    {
      key: 'stock_ratio',
      label: t('shipyardPrewarehouse.locations.list.columns.stockRatio'),
      mono: true,
      render: (row) => (
        <span className="prewarehouse-instock-object-ratio">
          {stockRatioText(row.remaining_quantity_total, row.actual_quantity_total)}
        </span>
      ),
    },
    {
      key: 'actual_storage_location',
      label: t('shipyardPrewarehouse.locations.list.columns.actualLocation'),
      render: (row) => {
        const missing = objectLocations(row).length === 0;
        const moveCount = Array.isArray(row?.storage_moves) ? row.storage_moves.length : 0;
        return (
          <span className="prewarehouse-instock-location-cell">
            <span className={`prewarehouse-cell-ellipsis${missing ? ' prewarehouse-muted' : ''}`} title={objectLocationsText(row, t)}>
              {objectLocationsText(row, t)}
            </span>
            {moveCount > 0 && (
              <span
                className="prewarehouse-instock-move-count"
                data-testid="prewarehouse-move-count"
              >
                {t('shipyardPrewarehouse.locations.move.recordCount', { count: moveCount })}
              </span>
            )}
          </span>
        );
      },
    },
    {
      key: 'stock_status',
      label: t('shipyardPrewarehouse.locations.list.columns.stockStatus'),
      render: (row) => (
        <span className={`prewarehouse-stock-status is-${String(row.stock_status || 'unknown').toLowerCase()}`}>
          {stockStatusText(row.stock_status, t)}
        </span>
      ),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.locations.list.columns.actions'),
      render: (row) => (
        <div className="prewarehouse-instock-row-actions">
          <button
            type="button"
            className="btn btn-sm"
            data-testid="prewarehouse-row-view"
            onClick={(event) => {
              event.stopPropagation();
              openDetail(row.object_id);
            }}
          >
            {t('shipyardPrewarehouse.actions.viewDetail')}
          </button>
          {canMove && row?.object_id && (
            <button
              type="button"
              className="btn btn-sm"
              data-testid="prewarehouse-row-move"
              onClick={(event) => {
                event.stopPropagation();
                openMoveFromRow(row);
              }}
            >
              {t('shipyardPrewarehouse.locations.move.action')}
            </button>
          )}
        </div>
      ),
    },
  ];

  const hasFilters = hasActiveFilters(filters);
  const filterOptionsLoading = filterOptionsState.status === 'loading';
  const activeChips = [];
  for (const field of COLUMN_TEXT_FIELDS) {
    for (const value of filters[field.key] || []) {
      activeChips.push({ key: field.key, value, label: inStockFilterFieldLabel(t, field.key), text: inStockFilterValueLabel(t, field.key, value) });
    }
  }
  for (const field of ENUM_FILTER_FIELDS) {
    for (const value of filters[field.key] || []) {
      activeChips.push({ key: field.key, value, label: inStockFilterFieldLabel(t, field.key), text: inStockFilterValueLabel(t, field.key, value) });
    }
  }
  for (const field of ARRAY_FILTER_FIELDS) {
    for (const value of filters[field.key] || []) {
      activeChips.push({ key: field.key, value, label: inStockFilterFieldLabel(t, field.key), text: inStockFilterValueLabel(t, field.key, value) });
    }
  }
  if (filters.locationMissing) {
    activeChips.push({ key: 'locationMissing', value: null, label: t('shipyardPrewarehouse.locations.filters.locationMissing'), text: '' });
  }
  if (filters.q) {
    activeChips.push({ key: 'q', value: null, label: t('shipyardPrewarehouse.locations.filters.q'), text: filters.q });
  }
  if (filters.hasPallet !== null) {
    activeChips.push({
      key: 'hasPallet',
      value: null,
      label: t('shipyardPrewarehouse.locations.filters.hasPallet'),
      text: filters.hasPallet
        ? t('shipyardPrewarehouse.locations.filters.hasPalletTrue')
        : t('shipyardPrewarehouse.locations.filters.hasPalletFalse'),
    });
  }
  const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(listState.total / LIST_PAGE_SIZE));
  const visibleDetailState = detailState?.endpoint === listEndpoint ? detailState : null;
  const detail = visibleDetailState?.data;

  function refreshAfterMove(objectId) {
    setReloadTick((value) => value + 1);
    if (objectId && visibleDetailState?.objectId === objectId) {
      openDetail(objectId);
    }
  }

  function openMoveFromDetail() {
    if (!canMove || !detail?.object) return;
    setMoveTarget({
      object: detail.object,
      specifications: Array.isArray(detail.specifications)
        ? detail.specifications
        : (Array.isArray(detail.object.specifications) ? detail.object.specifications : []),
    });
  }

  function handleMoved(move) {
    const movedObjectId = move?.object_id || moveTarget?.object?.object_id;
    setMoveTarget(null);
    setMoveNotice({
      kind: 'success',
      fromLocations: Array.isArray(move?.from_locations) ? move.from_locations : [],
      toLocation: move?.to_location || '',
      movedBy: move?.moved_by || '',
    });
    if (movedObjectId) refreshAfterMove(movedObjectId);
  }

  function handleMoveAccessDenied() {
    setMoveTarget(null);
    setMoveBlocked(true);
    setMoveNotice({
      kind: 'error',
      textKey: 'shipyardPrewarehouse.locations.move.errors.forbidden',
    });
  }

  let listEmptyMessage = t('shipyardPrewarehouse.locations.list.emptyFiltered');
  if (listState.loading) {
    listEmptyMessage = t('shipyardPrewarehouse.locations.list.loading');
  } else if (!hasFilters && listState.total === 0) {
    listEmptyMessage = (
      <div className="prewarehouse-instock-empty" data-testid="prewarehouse-instock-empty">
        <p>{t('shipyardPrewarehouse.locations.list.empty')}</p>
        <Link className="btn btn-primary" to="/shipyard-prewarehouse">
          {t('shipyardPrewarehouse.locations.list.emptyAction')}
        </Link>
      </div>
    );
  } else if (!listState.loading) {
    listEmptyMessage = (
      <div className="prewarehouse-instock-empty" data-testid="prewarehouse-instock-no-match">
        <p>{t('shipyardPrewarehouse.locations.list.emptyFiltered')}</p>
        <button type="button" className="btn btn-sm" onClick={clearAllFilters}>
          {t('shipyardPrewarehouse.locations.filters.clearAll')}
        </button>
      </div>
    );
  }

  return (
    <div
      className="shipyard-page prewarehouse-page prewarehouse-locations-page prewarehouse-instock-page"
      data-testid="prewarehouse-locations-page"
    >
      <PageHeader title={t('shipyardPrewarehouse.locations.title')}>
        {readable && (
          <button
            type="button"
            className="btn"
            data-testid="prewarehouse-instock-export"
            onClick={downloadInStockCsv}
            disabled={exportState.kind === 'loading'}
          >
            {exportState.kind === 'loading'
              ? t('shipyardPrewarehouse.locations.filters.export.busy')
              : t('shipyardPrewarehouse.locations.filters.export.action')}
          </button>
        )}
        <button
          type="button"
          className="btn"
          onClick={refreshAll}
          disabled={listState.loading}
        >
          {listState.loading ? t('common.loading') : t('shipyardPrewarehouse.refresh')}
        </button>
      </PageHeader>

      {exportState.kind !== 'idle' && (
        exportState.kind === 'error' ? (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid="prewarehouse-instock-export-feedback"
          >
            <span>{exportState.message}</span>
          </div>
        ) : (
          <div
            className="shipyard-notice"
            role="status"
            data-testid="prewarehouse-instock-export-feedback"
          >
            <span>{exportState.message}</span>
          </div>
        )
      )}

      {moveNotice?.kind === 'success' && (
        <div
          className="shipyard-notice prewarehouse-move-success"
          role="status"
          data-testid="prewarehouse-move-success"
        >
          <span>
            {t('shipyardPrewarehouse.locations.move.success', {
              from: locationListText(moveNotice.fromLocations, t),
              to: textOrDash(moveNotice.toLocation),
              movedBy: textOrDash(moveNotice.movedBy),
            })}
          </span>
        </div>
      )}
      {moveNotice?.kind === 'error' && (
        <div
          className="shipyard-notice shipyard-notice-error"
          role="alert"
          data-testid="prewarehouse-move-access-error"
        >
          <span>{t(moveNotice.textKey)}</span>
        </div>
      )}

      <section className="settings-section prewarehouse-instock-filter-panel">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.locations.filters.title')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.locations.filters.note')}</p>
          </div>
          <button
            type="button"
            className="btn"
            onClick={clearAllFilters}
            disabled={searchParams.toString() === ''}
            data-testid="prewarehouse-instock-clear-filters"
          >
            {t('shipyardPrewarehouse.locations.filters.clearAll')}
          </button>
        </div>

        {filterOptionsState.status === 'error' && (
          <div className="shipyard-notice shipyard-notice-error" role="alert" data-testid="prewarehouse-instock-filter-options-error">
            <span>{filterOptionsState.error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setReloadTick((value) => value + 1)}
              data-testid="prewarehouse-instock-filter-options-retry"
            >
              {t('common.retry')}
            </button>
          </div>
        )}

        <div
          className="prewarehouse-instock-column-filters"
          role="group"
          aria-label={t('shipyardPrewarehouse.locations.filters.title')}
          data-testid="prewarehouse-instock-column-filters"
        >
          <MultiSelectFilter
            id="prewarehouse-instock-filter-ship-no"
            label={t('shipyardPrewarehouse.locations.filters.columns.shipNo')}
            options={filterOptionsState.ship_no}
            selected={filters.shipNo}
            onChange={(values) => commitFilters({ ...filters, shipNo: values })}
            testId="prewarehouse-instock-filter-ship-no"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-pallet-no"
            label={t('shipyardPrewarehouse.locations.filters.columns.palletNo')}
            options={filterOptionsState.pallet_no}
            selected={filters.palletNo}
            onChange={(values) => commitFilters({ ...filters, palletNo: values })}
            testId="prewarehouse-instock-filter-pallet-no"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-drawing-no"
            label={t('shipyardPrewarehouse.locations.filters.columns.drawingNo')}
            options={filterOptionsState.drawing_no}
            selected={filters.drawingNo}
            onChange={(values) => commitFilters({ ...filters, drawingNo: values })}
            testId="prewarehouse-instock-filter-drawing-no"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-item-name"
            label={t('shipyardPrewarehouse.locations.filters.columns.itemName')}
            options={filterOptionsState.item_name}
            selected={filters.itemName}
            onChange={(values) => commitFilters({ ...filters, itemName: values })}
            testId="prewarehouse-instock-filter-item-name"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-material-spec"
            label={t('shipyardPrewarehouse.locations.filters.columns.materialSpec')}
            options={filterOptionsState.material_spec}
            selected={filters.materialSpec}
            onChange={(values) => commitFilters({ ...filters, materialSpec: values })}
            testId="prewarehouse-instock-filter-material-spec"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-object-type"
            label={t('shipyardPrewarehouse.locations.filters.columns.objectType')}
            options={filterOptionsState.object_type}
            selected={filters.objectTypes}
            onChange={(values) => commitFilters({ ...filters, objectTypes: values })}
            testId="prewarehouse-instock-filter-object-type"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
            formatOption={(value) => t(`shipyardPrewarehouse.locations.detail.objectTypes.${value}`, { defaultValue: String(value) })}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-stock-status"
            label={t('shipyardPrewarehouse.locations.filters.columns.stockStatus')}
            options={filterOptionsState.stock_status}
            selected={filters.stockStatuses}
            onChange={(values) => commitFilters({ ...filters, stockStatuses: values })}
            testId="prewarehouse-instock-filter-stock-status"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
            formatOption={(value) => t(`shipyardPrewarehouse.locations.stockStatuses.${value}`, { defaultValue: String(value) })}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-delivery-note"
            label={t('shipyardPrewarehouse.locations.list.columns.deliveryNotes')}
            options={filterOptionsState.delivery_note_no}
            selected={filters.deliveryNotes}
            onChange={(values) => commitFilters({ ...filters, deliveryNotes: values })}
            testId="prewarehouse-instock-filter-delivery-note"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-import-id"
            label={t('shipyardPrewarehouse.locations.list.columns.importId')}
            options={filterOptionsState.import_id}
            selected={filters.importIds}
            onChange={(values) => commitFilters({ ...filters, importIds: values })}
            testId="prewarehouse-instock-filter-import-id"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <MultiSelectFilter
            id="prewarehouse-instock-filter-actual-location"
            label={t('shipyardPrewarehouse.locations.list.columns.actualLocation')}
            options={filterOptionsState.actual_storage_location}
            selected={filters.locations}
            onChange={(values) => commitFilters({ ...filters, locations: values })}
            testId="prewarehouse-instock-filter-actual-location"
            loading={filterOptionsLoading}
            loadingText={t('shipyardPrewarehouse.locations.filters.optionsLoading')}
            emptyText={t('shipyardPrewarehouse.locations.filters.optionsEmpty')}
            clearText={t('shipyardPrewarehouse.locations.filters.clearColumn')}
          />
          <label className="prewarehouse-instock-missing-toggle" htmlFor="prewarehouse-instock-location-missing">
            <input
              id="prewarehouse-instock-location-missing"
              type="checkbox"
              checked={filters.locationMissing}
              onChange={() => toggleLocation(null)}
              data-testid="prewarehouse-instock-location-missing"
            />
            <span>{t('shipyardPrewarehouse.locations.filters.locationMissing')}</span>
          </label>
          <label className="prewarehouse-instock-field" htmlFor="prewarehouse-instock-has-pallet">
            <span>{t('shipyardPrewarehouse.locations.filters.hasPallet')}</span>
            <select
              id="prewarehouse-instock-has-pallet"
              className="form-select"
              value={filters.hasPallet === null ? '' : String(filters.hasPallet)}
              onChange={changeHasPallet}
            >
              <option value="">{t('shipyardPrewarehouse.locations.filters.hasPalletAll')}</option>
              <option value="true">{t('shipyardPrewarehouse.locations.filters.hasPalletTrue')}</option>
              <option value="false">{t('shipyardPrewarehouse.locations.filters.hasPalletFalse')}</option>
            </select>
          </label>
        </div>

        {activeChips.length > 0 && (
          <div className="prewarehouse-instock-active-filters" data-testid="prewarehouse-instock-active-filters">
            <span className="prewarehouse-instock-active-filters-label">
              {t('shipyardPrewarehouse.locations.filters.active')}：
            </span>
            {activeChips.map((chip, index) => (
              <span
                className="prewarehouse-instock-chip"
                key={`${chip.key}:${String(chip.value)}`}
                data-testid={`prewarehouse-instock-chip-${chip.key}-${index}`}
              >
                <span>{chip.text === '' ? chip.label : `${chip.label}：${chip.text}`}</span>
                <button
                  type="button"
                  aria-label={t('shipyardPrewarehouse.locations.filters.removeValue', { field: chip.label, value: chip.text })}
                  onClick={() => removeActiveChip(chip)}
                  data-testid={`prewarehouse-instock-chip-remove-${chip.key}-${index}`}
                >
                  &times;
                </button>
              </span>
            ))}
          </div>
        )}
      </section>

      <section className="settings-section prewarehouse-instock-locations-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.locations.summary.title')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.locations.summary.note')}</p>
          </div>
        </div>

        {summaryState.error && (
          <div className="shipyard-notice shipyard-notice-error" role="alert">
            <span>{summaryState.error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setReloadTick((value) => value + 1)}
            >
              {t('common.retry')}
            </button>
          </div>
        )}

        {!summaryState.error && summaryState.loading && (
          <div className="prewarehouse-empty" role="status">
            {t('shipyardPrewarehouse.locations.summary.loading')}
          </div>
        )}

        {!summaryState.error && !summaryState.loading && summaryState.locations.length === 0 && (
          <div
            className="prewarehouse-empty prewarehouse-locations-empty"
            role="status"
            data-testid="prewarehouse-location-summary-empty"
          >
            <p>
              {hasFilters
                ? t('shipyardPrewarehouse.locations.summary.emptyFiltered')
                : t('shipyardPrewarehouse.locations.summary.empty')}
            </p>
          </div>
        )}

        {!summaryState.error && !summaryState.loading && summaryState.locations.length > 0 && (
          <div
            className="prewarehouse-location-grid"
            data-testid="prewarehouse-location-grid"
          >
            {summaryState.locations.map((location) => {
              const value = location.actual_storage_location;
              const selected = value === null
                ? filters.locationMissing
                : filters.locations.includes(value);
              const name = value === null
                ? t('shipyardPrewarehouse.locations.unrecordedLocation')
                : value;
              return (
                <button
                  key={value === null ? '__missing__' : `card:${value}`}
                  type="button"
                  className={`prewarehouse-location-card is-occupied${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected}
                  data-testid="prewarehouse-location-card"
                  data-state="occupied"
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => toggleLocation(value)}
                >
                  <span className="prewarehouse-location-card-head">
                    <span className="prewarehouse-location-card-name">{name}</span>
                    <span className="prewarehouse-location-card-badges">
                      <span className="prewarehouse-location-card-state">
                        {t('shipyardPrewarehouse.locations.summary.inStock')}
                      </span>
                      {selected && (
                        <span className="prewarehouse-location-card-selected">
                          ✓ {t('shipyardPrewarehouse.locations.summary.selected')}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="prewarehouse-location-card-counts">
                    {t('shipyardPrewarehouse.locations.summary.counts', {
                      objects: location.object_count ?? '—',
                      items: location.item_count ?? '—',
                    })}
                  </span>
                  <span className="prewarehouse-location-card-quantity">
                    {t('shipyardPrewarehouse.locations.summary.actualTotal', {
                      quantity: formatQuantity(location.actual_quantity_total),
                    })}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      <section className="settings-section prewarehouse-instock-list">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.locations.list.title')}</h3>
            <p className="settings-note">{t('shipyardPrewarehouse.locations.list.note')}</p>
          </div>
        </div>

        {listState.error && (
          <div className="shipyard-notice shipyard-notice-error" role="alert">
            <span>{listState.error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setReloadTick((value) => value + 1)}
            >
              {t('common.retry')}
            </button>
          </div>
        )}

        {!listState.error && (
          <DataTable
            columns={columns}
            data={listState.objects}
            rowKey="object_id"
            onRowClick={(row) => openDetail(row.object_id)}
            emptyMessage={listEmptyMessage}
            pagination={listState.total > 0
              ? { page, pages, total: listState.total }
              : null}
            onPageChange={changePage}
            exportable={false}
          />
        )}
      </section>

      {visibleDetailState && (
        <Modal
          title={t('shipyardPrewarehouse.locations.detail.title')}
          onClose={closeDetail}
          size="wide"
          footer={(
            <>
              {canMove && detail?.object && (
                <button
                  type="button"
                  className="btn"
                  data-testid="prewarehouse-detail-move"
                  onClick={openMoveFromDetail}
                >
                  {t('shipyardPrewarehouse.locations.move.action')}
                </button>
              )}
              <button type="button" className="btn" onClick={closeDetail}>
                {t('common.close')}
              </button>
            </>
          )}
        >
          <div data-testid="prewarehouse-instock-detail">
            {visibleDetailState.loading && (
              <div className="prewarehouse-empty" role="status">
                {t('shipyardPrewarehouse.locations.detail.loading')}
              </div>
            )}
            {visibleDetailState.error && (
              <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
                <span>{visibleDetailState.error}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openDetail(visibleDetailState.objectId)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {detail && <InStockDetailContent detail={detail} t={t} />}
          </div>
        </Modal>
      )}

      {moveTarget && canMove && (
        <StockMoveModal
          object={moveTarget.object}
          identityText={objectIdentityText(moveTarget.object)}
          typeText={objectTypeText(moveTarget.object, t)}
          specifications={moveTarget.specifications}
          currentLocationsText={objectLocationsText(moveTarget.object, t)}
          onCancel={() => setMoveTarget(null)}
          onMoved={handleMoved}
          onRefresh={refreshAfterMove}
          onAccessDenied={handleMoveAccessDenied}
        />
      )}
    </div>
  );
}

export default function ShipyardPrewarehouseLocations() {
  const { t } = useTranslation();
  const { warehouseId } = useWarehouse();
  const { user } = useAuth() || {};

  if (!warehouseId) {
    return (
      <div
        className="shipyard-page prewarehouse-page prewarehouse-locations-page prewarehouse-instock-page"
        data-testid="prewarehouse-locations-page"
      >
        <PageHeader title={t('shipyardPrewarehouse.locations.title')} />
        <div className="shipyard-notice shipyard-notice-warning" role="status">
          <span>{t('shipyardPrewarehouse.warehouseRequired')}</span>
        </div>
      </div>
    );
  }

  if (!canReadInStock(user)) {
    return (
      <div
        className="shipyard-page prewarehouse-page prewarehouse-locations-page prewarehouse-instock-page"
        data-testid="prewarehouse-locations-page"
      >
        <PageHeader title={t('shipyardPrewarehouse.locations.title')} />
        <div
          className="shipyard-notice shipyard-notice-warning"
          role="status"
          data-testid="prewarehouse-locations-no-access"
        >
          <span>{t('shipyardPrewarehouse.locations.noAccess')}</span>
        </div>
      </div>
    );
  }

  return <InStockContent key={warehouseId} warehouseId={warehouseId} />;
}

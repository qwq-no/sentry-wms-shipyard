import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import PrewarehouseLabelPhotoViewer from '../components/PrewarehouseLabelPhotoViewer.jsx';
import StockMoveModal from '../components/StockMoveModal.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import { canMoveInStock, canReadInStock } from '../utils/shipyardStockMoves.js';
import { useWarehouse } from '../warehouse.jsx';

const LIST_PAGE_SIZE = 50;
const IMPORT_FACET_PAGE_SIZE = 200;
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
    const value = (searchParams.get(field.param) || '').trim();
    textValues[field.key] = value && value.length <= field.max ? value : '';
  }
  const rawObjectType = (searchParams.get('object_type') || '').trim();
  const rawStockStatus = (searchParams.get('stock_status') || '').trim();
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
      objectType: OBJECT_TYPE_VALUES.includes(rawObjectType) ? rawObjectType : '',
      stockStatus: STOCK_STATUS_VALUES.includes(rawStockStatus) ? rawStockStatus : '',
    },
  };
}

function columnDraftsFromFilters(filters) {
  const drafts = {};
  for (const field of COLUMN_TEXT_FIELDS) {
    drafts[field.key] = filters[field.key] || '';
  }
  return drafts;
}

function appendColumnFilterParams(params, filters) {
  for (const field of COLUMN_TEXT_FIELDS) {
    if (filters[field.key]) params.set(field.param, filters[field.key]);
  }
  if (filters.objectType) params.set('object_type', filters.objectType);
  if (filters.stockStatus) params.set('stock_status', filters.stockStatus);
}

function filtersToSearchParams(filters) {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  for (const location of filters.locations) {
    params.append('actual_storage_location', location);
  }
  if (filters.locationMissing) params.set('location_missing', 'true');
  for (const deliveryNote of filters.deliveryNotes) {
    params.append('delivery_note_no', deliveryNote);
  }
  for (const importId of filters.importIds) {
    params.append('import_id', importId);
  }
  if (filters.hasPallet !== null) {
    params.set('has_pallet', String(filters.hasPallet));
  }
  appendColumnFilterParams(params, filters);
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
    || COLUMN_TEXT_FIELDS.some((field) => Boolean(filters[field.key]))
    || Boolean(filters.objectType)
    || Boolean(filters.stockStatus),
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
  if (filters.q) params.set('q', filters.q);
  for (const deliveryNote of filters.deliveryNotes) {
    params.append('delivery_note_no', deliveryNote);
  }
  for (const importId of filters.importIds) {
    params.append('import_id', importId);
  }
  if (filters.hasPallet !== null) {
    params.set('has_pallet', String(filters.hasPallet));
  }
  appendColumnFilterParams(params, filters);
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

function unfilteredLocationQuery(warehouseId) {
  return `/shipyard/prewarehouse/in-stock-locations?warehouse_id=${warehouseId}`;
}

function importFacetQuery(warehouseId, offset) {
  return '/shipyard/prewarehouse/in-stock-objects'
    + `?warehouse_id=${warehouseId}&limit=${IMPORT_FACET_PAGE_SIZE}&offset=${offset}`;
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

function specificationInfo(object, t) {
  const specs = Array.isArray(object?.specifications)
    ? object.specifications.filter((spec) => spec && typeof spec === 'object')
    : [];
  const declared = Number(object?.specification_count);
  const count = Number.isSafeInteger(declared) && declared >= 0 ? declared : specs.length;
  const names = uniqueStrings(specs.map((spec) => materialSpecText(spec?.material_spec, t)));
  if (count === 0) return t('shipyardPrewarehouse.locations.detail.noSpecification');
  const countText = t('shipyardPrewarehouse.locations.detail.specificationCount', { count });
  return names.length > 0 ? `${countText} · ${names.join('、')}` : countText;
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

function SpecificationStockSummary({ object, t }) {
  const specs = Array.isArray(object?.specifications)
    ? object.specifications.filter((spec) => spec && typeof spec === 'object')
    : [];
  return (
    <div className="prewarehouse-instock-spec-summaries">
      <span className="prewarehouse-instock-item-names">
        {specificationInfo(object, t)}
      </span>
      {specs.length > 0 && (
        <div className="prewarehouse-instock-spec-lines">
          {specs.map((spec, index) => (
            <div
              key={`${spec.material_spec ?? '__empty__'}:${index}`}
              className="prewarehouse-instock-spec-line"
              data-testid="prewarehouse-instock-summary-spec"
            >
              <span className="prewarehouse-instock-spec-name">
                {materialSpecText(spec.material_spec, t)}
              </span>
              <span className="mono prewarehouse-instock-spec-ratio">
                {stockRatioText(spec.remaining_quantity, spec.actual_quantity)}
              </span>
              <span className={`prewarehouse-stock-status is-${String(spec.stock_status || 'unknown').toLowerCase()}`}>
                {stockStatusText(spec.stock_status, t)}
              </span>
              <span className="prewarehouse-instock-spec-breakdown">
                {t('shipyardPrewarehouse.locations.list.columns.stockBreakdown', {
                  actual: formatQuantity(spec.actual_quantity),
                  outbound: formatQuantity(spec.outbound_quantity),
                  remaining: formatQuantity(spec.remaining_quantity),
                })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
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
  const [paging, setPaging] = useState(() => ({
    filterSignature,
    offset: 0,
  }));
  const offset = paging.filterSignature === filterSignature ? paging.offset : 0;
  const listEndpoint = objectsQuery(warehouseId, filters, offset);
  const summaryEndpoint = locationSummaryQuery(warehouseId, filters);
  const locationOptionsEndpoint = unfilteredLocationQuery(warehouseId);

  const [listState, setListState] = useState({
    loading: true, error: '', objects: [], total: 0,
  });
  const [summaryState, setSummaryState] = useState({
    loading: true, error: '', locations: [],
  });
  const [locationOptionsState, setLocationOptionsState] = useState({
    loading: true, error: '', locations: [],
  });
  const [importOptionsState, setImportOptionsState] = useState({
    loading: true, error: '', options: [],
  });
  const [reloadTick, setReloadTick] = useState(0);
  const [noteDraft, setNoteDraft] = useState('');
  const [detailState, setDetailState] = useState(null);
  const [moveTarget, setMoveTarget] = useState(null);
  const [moveBlocked, setMoveBlocked] = useState(false);
  const [moveNotice, setMoveNotice] = useState(null);
  const [columnDraftState, setColumnDraftState] = useState(() => ({
    signature: filterSignature,
    values: columnDraftsFromFilters(filters),
    error: '',
  }));
  const [exportState, setExportState] = useState({ kind: 'idle', message: '' });
  const detailRequestRef = useRef(0);
  const queryInputRef = useRef(null);
  const exportSeqRef = useRef(0);
  const exportControllerRef = useRef(null);
  const exportBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const canMove = canMoveInStock(user) && !moveBlocked;
  const readable = canReadInStock(user);
  const columnDrafts = columnDraftState.signature === filterSignature
    ? columnDraftState.values
    : columnDraftsFromFilters(filters);
  const columnError = columnDraftState.signature === filterSignature
    ? columnDraftState.error
    : '';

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
      setLocationOptionsState({ loading: true, error: '', locations: [] });
      try {
        const response = await api.get(locationOptionsEndpoint);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (!response.ok || !data) {
          setLocationOptionsState({
            loading: false,
            error: t('shipyardPrewarehouse.locations.filters.locationsLoadError'),
            locations: [],
          });
          return;
        }
        setLocationOptionsState({
          loading: false,
          error: '',
          locations: Array.isArray(data.locations) ? data.locations : [],
        });
      } catch {
        if (!cancelled) {
          setLocationOptionsState({
            loading: false,
            error: t('shipyardPrewarehouse.locations.filters.locationsLoadError'),
            locations: [],
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [locationOptionsEndpoint, reloadTick, t]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(async () => {
      if (cancelled) return;
      setImportOptionsState({ loading: true, error: '', options: [] });
      const byImportId = new Map();
      try {
        let pageOffset = 0;
        let total = Infinity;
        while (pageOffset === 0 || pageOffset < total) {
          const response = await api.get(importFacetQuery(warehouseId, pageOffset));
          const data = await response.json().catch(() => null);
          if (cancelled) return;
          if (!response.ok || !data) {
            setImportOptionsState({
              loading: false,
              error: t('shipyardPrewarehouse.locations.filters.importsLoadError'),
              options: [],
            });
            return;
          }
          const objects = Array.isArray(data.objects) ? data.objects : [];
          for (const object of objects) {
            if (!object) continue;
            const sourceById = new Map();
            for (const source of Array.isArray(object.sources) ? object.sources : []) {
              if (source?.import_id) {
                sourceById.set(String(source.import_id), source);
              }
            }
            const objectImportIds = new Set();
            for (const importId of Array.isArray(object.import_ids) ? object.import_ids : []) {
              if (importId) objectImportIds.add(String(importId));
            }
            for (const importId of sourceById.keys()) objectImportIds.add(importId);
            for (const importId of objectImportIds) {
              if (byImportId.has(importId)) continue;
              const source = sourceById.get(importId);
              byImportId.set(importId, {
                importId,
                sourceFileName: source?.source_file_name || importId,
              });
            }
          }
          const parsedTotal = Number(data.total);
          if (!Number.isSafeInteger(parsedTotal) || parsedTotal < 0) {
            setImportOptionsState({
              loading: false,
              error: t('shipyardPrewarehouse.locations.filters.importsLoadError'),
              options: [],
            });
            return;
          }
          total = parsedTotal;
          if (objects.length === 0) break;
          pageOffset += IMPORT_FACET_PAGE_SIZE;
        }
        if (!cancelled) {
          setImportOptionsState({
            loading: false,
            error: '',
            options: Array.from(byImportId.values()),
          });
        }
      } catch {
        if (!cancelled) {
          setImportOptionsState({
            loading: false,
            error: t('shipyardPrewarehouse.locations.filters.importsLoadError'),
            options: [],
          });
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [reloadTick, t, warehouseId]);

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

  function commitFilters(nextFilters, columnDraftValues = columnDrafts) {
    const params = filtersToSearchParams(nextFilters);
    const nextSignature = params.toString();
    if (nextSignature !== filterSignature) {
      setPaging({ filterSignature: nextSignature, offset: 0 });
    }
    setColumnDraftState({
      signature: nextSignature,
      values: columnDraftValues,
      error: '',
    });
    setSearchParams(params);
  }

  function clearAllFilters() {
    setNoteDraft('');
    setColumnDraftState({
      signature: '',
      values: columnDraftsFromFilters({
        shipNo: '',
        palletNo: '',
        drawingNo: '',
        itemName: '',
        materialSpec: '',
      }),
      error: '',
    });
    setPaging({ filterSignature: '', offset: 0 });
    setSearchParams(new URLSearchParams());
  }

  function applyKeyword(event) {
    event.preventDefault();
    const q = (queryInputRef.current?.value || '').trim();
    commitFilters({ ...filters, q });
  }

  function toggleLocation(location) {
    if (location === null) {
      commitFilters({ ...filters, locationMissing: !filters.locationMissing });
      return;
    }
    const locations = filters.locations.includes(location)
      ? filters.locations.filter((value) => value !== location)
      : [...filters.locations, location];
    commitFilters({ ...filters, locations });
  }

  function toggleImport(importId) {
    const importIds = filters.importIds.includes(importId)
      ? filters.importIds.filter((value) => value !== importId)
      : [...filters.importIds, importId];
    commitFilters({ ...filters, importIds });
  }

  function changeHasPallet(event) {
    const value = event.target.value;
    commitFilters({
      ...filters,
      hasPallet: value === 'true' ? true : value === 'false' ? false : null,
    });
  }

  function changeColumnDraft(fieldKey, value) {
    setColumnDraftState((previous) => {
      const base = previous.signature === filterSignature
        ? previous
        : {
          signature: filterSignature,
          values: columnDraftsFromFilters(filters),
          error: '',
        };
      return {
        ...base,
        values: { ...base.values, [fieldKey]: value },
        error: '',
      };
    });
  }

  function applyColumnFilters(event) {
    event.preventDefault();
    const next = {};
    for (const field of COLUMN_TEXT_FIELDS) {
      const raw = String(columnDrafts[field.key] ?? '').trim();
      if (raw.length > field.max) {
        setColumnDraftState({
          signature: filterSignature,
          values: columnDrafts,
          error: t('shipyardPrewarehouse.locations.filters.columns.tooLong', {
            label: t(`shipyardPrewarehouse.locations.filters.columns.${field.key}`),
            max: field.max,
          }),
        });
        return;
      }
      next[field.key] = raw;
    }
    commitFilters({ ...filters, ...next }, { ...columnDrafts, ...next });
  }

  function changeObjectType(event) {
    const value = event.target.value;
    commitFilters({
      ...filters,
      objectType: OBJECT_TYPE_VALUES.includes(value) ? value : '',
    });
  }

  function changeStockStatus(event) {
    const value = event.target.value;
    commitFilters({
      ...filters,
      stockStatus: STOCK_STATUS_VALUES.includes(value) ? value : '',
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
      const filename = exportFilename(response);
      triggerCsvDownload(blob, filename);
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

  function addDeliveryNote(event) {
    event.preventDefault();
    const deliveryNote = noteDraft.trim();
    if (!deliveryNote) return;
    if (!filters.deliveryNotes.includes(deliveryNote)) {
      commitFilters({
        ...filters,
        deliveryNotes: [...filters.deliveryNotes, deliveryNote],
      });
    }
    setNoteDraft('');
  }

  function removeDeliveryNote(deliveryNote) {
    commitFilters({
      ...filters,
      deliveryNotes: filters.deliveryNotes.filter((value) => value !== deliveryNote),
    });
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
      key: 'object_type',
      label: t('shipyardPrewarehouse.locations.list.columns.objectType'),
      render: (row) => objectTypeText(row, t),
    },
    {
      key: 'ship_no',
      label: t('shipyardPrewarehouse.locations.list.columns.shipNo'),
      render: (row) => (
        <div className="prewarehouse-instock-object-cell">
          <span className="mono">{textOrDash(row.ship_no)}</span>
          <button
            type="button"
            className="btn btn-sm"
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
    {
      key: 'object_identity',
      label: t('shipyardPrewarehouse.locations.list.columns.identity'),
      render: (row) => (
        <span className="prewarehouse-instock-identity">{objectIdentityText(row)}</span>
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
            <span className={missing ? 'prewarehouse-muted' : ''}>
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
      key: 'specifications',
      label: t('shipyardPrewarehouse.locations.list.columns.specifications'),
      render: (row) => (
        <SpecificationStockSummary object={row} t={t} />
      ),
    },
    {
      key: 'item_names',
      label: t('shipyardPrewarehouse.locations.list.columns.itemNames'),
      render: (row) => (
        <span className="prewarehouse-instock-item-names">{itemNamesText(row.item_names)}</span>
      ),
    },
    {
      key: 'item_count',
      label: t('shipyardPrewarehouse.locations.list.columns.itemCount'),
      render: (row) => row.item_count ?? '—',
    },
    {
      key: 'actual_quantity_total',
      label: t('shipyardPrewarehouse.locations.list.columns.actualTotal'),
      mono: true,
      render: (row) => formatQuantity(row.actual_quantity_total),
    },
    {
      key: 'outbound_quantity_total',
      label: t('shipyardPrewarehouse.locations.list.columns.outboundTotal'),
      mono: true,
      render: (row) => formatQuantity(row.outbound_quantity_total),
    },
    {
      key: 'remaining_quantity_total',
      label: t('shipyardPrewarehouse.locations.list.columns.remainingTotal'),
      mono: true,
      render: (row) => formatQuantity(row.remaining_quantity_total),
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
      key: 'stock_status',
      label: t('shipyardPrewarehouse.locations.list.columns.stockStatus'),
      render: (row) => (
        <span className={`prewarehouse-stock-status is-${String(row.stock_status || 'unknown').toLowerCase()}`}>
          {stockStatusText(row.stock_status, t)}
        </span>
      ),
    },
    {
      key: 'delivery_note_nos',
      label: t('shipyardPrewarehouse.locations.list.columns.deliveryNotes'),
      mono: true,
      render: (row) => deliveryNotesText(row),
    },
    {
      key: 'received_by_at',
      label: t('shipyardPrewarehouse.locations.list.columns.receivedByAt'),
      render: (row) => (
        <span className="prewarehouse-instock-received">
          <span>{textOrDash(row.received_by)}</span>
          <span className="prewarehouse-instock-source-sheet">
            {formatDateTime(row.received_at)}
          </span>
        </span>
      ),
    },
  ];

  const hasFilters = hasActiveFilters(filters);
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
        </div>

        <form className="prewarehouse-instock-search" role="search" onSubmit={applyKeyword}>
          <label htmlFor="prewarehouse-instock-keyword">
            <span>{t('shipyardPrewarehouse.locations.filters.q')}</span>
            <input
              key={filters.q}
              ref={queryInputRef}
              id="prewarehouse-instock-keyword"
              className="form-input"
              defaultValue={filters.q}
              placeholder={t('shipyardPrewarehouse.locations.filters.qPlaceholder')}
            />
          </label>
          <button type="submit" className="btn btn-primary">
            {t('shipyardPrewarehouse.locations.filters.apply')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={clearAllFilters}
            disabled={searchParams.toString() === ''}
          >
            {t('shipyardPrewarehouse.locations.filters.clearAll')}
          </button>
        </form>

        <form
          className="prewarehouse-instock-column-filters"
          role="search"
          aria-label={t('shipyardPrewarehouse.locations.filters.columns.title')}
          onSubmit={applyColumnFilters}
        >
          <div className="prewarehouse-instock-column-heading">
            <strong>{t('shipyardPrewarehouse.locations.filters.columns.title')}</strong>
            <span className="settings-note">
              {t('shipyardPrewarehouse.locations.filters.columns.hint')}
            </span>
          </div>
          {COLUMN_TEXT_FIELDS.map((field) => (
            <label
              key={field.key}
              className="prewarehouse-instock-column-field"
              htmlFor={`prewarehouse-instock-column-${field.param}`}
            >
              <span>{t(`shipyardPrewarehouse.locations.filters.columns.${field.key}`)}</span>
              <input
                id={`prewarehouse-instock-column-${field.param}`}
                className="form-input"
                value={columnDrafts[field.key] ?? ''}
                onChange={(event) => changeColumnDraft(field.key, event.target.value)}
              />
            </label>
          ))}
          <label
            className="prewarehouse-instock-column-field"
            htmlFor="prewarehouse-instock-column-object-type"
          >
            <span>{t('shipyardPrewarehouse.locations.filters.columns.objectType')}</span>
            <select
              id="prewarehouse-instock-column-object-type"
              className="form-select"
              value={filters.objectType}
              onChange={changeObjectType}
            >
              <option value="">{t('shipyardPrewarehouse.locations.filters.columns.all')}</option>
              {OBJECT_TYPE_VALUES.map((type) => (
                <option key={type} value={type}>
                  {t(`shipyardPrewarehouse.locations.detail.objectTypes.${type}`)}
                </option>
              ))}
            </select>
          </label>
          <label
            className="prewarehouse-instock-column-field"
            htmlFor="prewarehouse-instock-column-stock-status"
          >
            <span>{t('shipyardPrewarehouse.locations.filters.columns.stockStatus')}</span>
            <select
              id="prewarehouse-instock-column-stock-status"
              className="form-select"
              value={filters.stockStatus}
              onChange={changeStockStatus}
            >
              <option value="">{t('shipyardPrewarehouse.locations.filters.columns.all')}</option>
              {STOCK_STATUS_VALUES.map((status) => (
                <option key={status} value={status}>
                  {t(`shipyardPrewarehouse.locations.stockStatuses.${status}`)}
                </option>
              ))}
            </select>
          </label>
          <div className="prewarehouse-instock-column-actions">
            <button
              type="submit"
              className="btn"
              data-testid="prewarehouse-instock-column-apply"
            >
              {t('shipyardPrewarehouse.locations.filters.columns.apply')}
            </button>
          </div>
          {columnError && (
            <p
              className="prewarehouse-instock-column-error"
              role="alert"
              data-testid="prewarehouse-instock-column-error"
            >
              {columnError}
            </p>
          )}
        </form>

        <div className="prewarehouse-instock-filter-grid">
          <label
            className="prewarehouse-instock-field"
            htmlFor="prewarehouse-instock-has-pallet"
          >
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

          <fieldset className="prewarehouse-instock-fieldset">
            <legend>{t('shipyardPrewarehouse.locations.filters.locations')}</legend>
            {locationOptionsState.loading && (
              <span className="prewarehouse-instock-options-note" role="status">
                {t('shipyardPrewarehouse.locations.filters.locationsLoading')}
              </span>
            )}
            {locationOptionsState.error && (
              <span className="prewarehouse-instock-options-error" role="alert">
                {locationOptionsState.error}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setReloadTick((value) => value + 1)}
                >
                  {t('common.retry')}
                </button>
              </span>
            )}
            {!locationOptionsState.loading
              && !locationOptionsState.error
              && locationOptionsState.locations.length === 0 && (
                <span className="prewarehouse-instock-options-note">
                  {t('shipyardPrewarehouse.locations.filters.locationsEmpty')}
                </span>
              )}
            {!locationOptionsState.loading
              && !locationOptionsState.error
              && locationOptionsState.locations.length > 0 && (
                <div className="prewarehouse-instock-options">
                  {locationOptionsState.locations.map((location) => {
                    const value = location.actual_storage_location;
                    const selected = value === null
                      ? filters.locationMissing
                      : filters.locations.includes(value);
                    return (
                      <button
                        key={value === null ? '__missing__' : `location:${value}`}
                        type="button"
                        className={`prewarehouse-instock-option${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        data-testid="prewarehouse-location-option"
                        onClick={() => toggleLocation(value)}
                      >
                        {value === null
                          ? t('shipyardPrewarehouse.locations.unrecordedLocation')
                          : value}
                        {selected && <span aria-hidden="true"> ✓</span>}
                      </button>
                    );
                  })}
                </div>
              )}
          </fieldset>

          <fieldset className="prewarehouse-instock-fieldset">
            <legend>{t('shipyardPrewarehouse.locations.filters.imports')}</legend>
            {importOptionsState.loading && (
              <span className="prewarehouse-instock-options-note" role="status">
                {t('shipyardPrewarehouse.locations.filters.importsLoading')}
              </span>
            )}
            {importOptionsState.error && (
              <span className="prewarehouse-instock-options-error" role="alert">
                {importOptionsState.error}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setReloadTick((value) => value + 1)}
                >
                  {t('common.retry')}
                </button>
              </span>
            )}
            {!importOptionsState.loading
              && !importOptionsState.error
              && importOptionsState.options.length === 0 && (
                <span className="prewarehouse-instock-options-note">
                  {t('shipyardPrewarehouse.locations.filters.importsEmpty')}
                </span>
              )}
            {!importOptionsState.loading
              && !importOptionsState.error
              && importOptionsState.options.length > 0 && (
                <div className="prewarehouse-instock-options">
                  {importOptionsState.options.map((option) => {
                    const selected = filters.importIds.includes(option.importId);
                    return (
                      <button
                        key={option.importId}
                        type="button"
                        className={`prewarehouse-instock-option${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        data-testid="prewarehouse-import-option"
                        onClick={() => toggleImport(option.importId)}
                      >
                        {option.sourceFileName}
                        {selected && <span aria-hidden="true"> ✓</span>}
                      </button>
                    );
                  })}
                </div>
              )}
          </fieldset>
        </div>

        <div className="prewarehouse-instock-delivery-filter">
          <form className="prewarehouse-instock-inline-form" onSubmit={addDeliveryNote}>
            <label htmlFor="prewarehouse-instock-delivery-note">
              <span>{t('shipyardPrewarehouse.locations.filters.deliveryNote')}</span>
              <input
                id="prewarehouse-instock-delivery-note"
                className="form-input"
                value={noteDraft}
                onChange={(event) => setNoteDraft(event.target.value)}
                placeholder={t('shipyardPrewarehouse.locations.filters.deliveryNotePlaceholder')}
              />
            </label>
            <button type="submit" className="btn" disabled={!noteDraft.trim()}>
              {t('shipyardPrewarehouse.locations.filters.addDeliveryNote')}
            </button>
          </form>
          <div className="prewarehouse-instock-delivery-chips">
            <span className="prewarehouse-instock-chips-label">
              {t('shipyardPrewarehouse.locations.filters.selectedDeliveryNotes')}
            </span>
            {filters.deliveryNotes.length === 0 ? (
              <span className="prewarehouse-instock-options-note">
                {t('shipyardPrewarehouse.locations.filters.noDeliveryNotes')}
              </span>
            ) : filters.deliveryNotes.map((deliveryNote) => (
              <span className="prewarehouse-instock-chip" key={deliveryNote}>
                <span>{deliveryNote}</span>
                <button
                  type="button"
                  aria-label={t('shipyardPrewarehouse.locations.filters.removeDeliveryNote', {
                    value: deliveryNote,
                  })}
                  onClick={() => removeDeliveryNote(deliveryNote)}
                >
                  &times;
                </button>
              </span>
            ))}
          </div>
        </div>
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

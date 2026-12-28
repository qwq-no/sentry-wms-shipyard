import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { useAuth } from '../auth.jsx';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import PageHeader from '../components/PageHeader.jsx';
import {
  PrewarehouseCsvExportButton,
  PrewarehouseCsvExportFeedback,
} from '../components/PrewarehouseCsvExportControls.jsx';
import { formatDateTime, formatQuantity } from '../utils/shipyardDisplay.js';
import {
  runPagedCsvExport,
  usePagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';
import { useWarehouse } from '../warehouse.jsx';

const LIST_PAGE_SIZE = 50;
const INBOUND_WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER'];
const EXCEPTION_TYPES = ['NOT_ARRIVED', 'SHORT', 'OVER', 'UNEXPECTED'];
const TYPE_ACTIONS = {
  NOT_ARRIVED: ['RESHIP', 'CANCEL'],
  SHORT: ['RESHIP', 'ACCEPT_SHORT'],
  OVER: ['RETURN', 'ACCEPT_STOCK'],
  UNEXPECTED: ['REASSIGN', 'ADD_EXPECTED', 'RETURN'],
};
const LIST_PATH = '/shipyard/prewarehouse/inbound-exceptions';

function textOrDash(value, t) {
  if (value === null || value === undefined || value === '') {
    return t('shipyardPrewarehouse.inboundExceptions.emptyValue');
  }
  return String(value);
}

function csvText(value) {
  return value === null || value === undefined ? '' : String(value);
}

function inboundExceptionsFilterQuery(warehouseId, status, type, deliveryNote, paging = {}) {
  const query = new URLSearchParams({ warehouse_id: String(warehouseId) });
  if (paging.limit !== undefined) query.set('limit', String(paging.limit));
  if (paging.offset !== undefined) query.set('offset', String(paging.offset));
  if (status) query.set('status', status);
  if (type) query.set('type', type);
  if (deliveryNote) query.set('delivery_note_no', deliveryNote);
  return query;
}

function typeText(value, t) {
  if (!value) return t('shipyardPrewarehouse.inboundExceptions.emptyValue');
  return t(`shipyardPrewarehouse.inboundExceptions.types.${value}`, {
    defaultValue: String(value),
  });
}

function statusText(value, t) {
  if (!value) return t('shipyardPrewarehouse.inboundExceptions.emptyValue');
  return t(`shipyardPrewarehouse.inboundExceptions.statuses.${value}`, {
    defaultValue: String(value),
  });
}

function targetKindText(value, t) {
  if (!value) return t('shipyardPrewarehouse.inboundExceptions.emptyValue');
  const key = String(value).toUpperCase();
  return t(`shipyardPrewarehouse.inboundExceptions.targetKinds.${key}`, {
    defaultValue: String(value),
  });
}

function resolutionText(value, t) {
  if (!value) return t('shipyardPrewarehouse.inboundExceptions.emptyValue');
  return t(`shipyardPrewarehouse.inboundExceptions.actions.${value}`, {
    defaultValue: String(value),
  });
}

function objectIdentityOf(item, t) {
  const kind = String(item?.target_kind || '').toUpperCase();
  if (kind === 'PALLET') return textOrDash(item?.pallet_no, t);
  if (kind === 'DRAWING') return textOrDash(item?.drawing_no, t);
  if (kind === 'MANUAL') return textOrDash(item?.item_name, t);
  return textOrDash(item?.pallet_no ?? item?.drawing_no ?? item?.item_name, t);
}

function exceptionObjectIdentity(item) {
  const kind = String(item?.target_kind || '').toUpperCase();
  if (kind === 'PALLET') return csvText(item?.pallet_no);
  if (kind === 'DRAWING') return csvText(item?.drawing_no);
  if (kind === 'MANUAL') return csvText(item?.item_name);
  return csvText(item?.pallet_no ?? item?.drawing_no ?? item?.item_name);
}

function buildInboundExceptionsCsvColumns(t) {
  return [
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.deliveryNote'),
      value: (row) => csvText(row?.delivery_note_no),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.type'),
      value: (row) => (row?.type ? typeText(row.type, t) : ''),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.targetKind'),
      value: (row) => (row?.target_kind ? targetKindText(row.target_kind, t) : ''),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.objectKey'),
      value: (row) => exceptionObjectIdentity(row),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.shipNo'),
      value: (row) => csvText(row?.ship_no),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.itemName'),
      value: (row) => csvText(row?.item_name),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.materialSpec'),
      value: (row) => csvText(row?.material_spec),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.expected'),
      numeric: true,
      value: (row) => row?.expected_quantity ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.actual'),
      numeric: true,
      value: (row) => row?.actual_quantity ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.difference'),
      numeric: true,
      value: (row) => row?.difference_quantity ?? '',
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.status'),
      value: (row) => (row?.status ? statusText(row.status, t) : ''),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.generatedAt'),
      value: (row) => csvText(row?.generated_at),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.resolution'),
      value: (row) => (row?.resolution ? resolutionText(row.resolution, t) : ''),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.resolvedBy'),
      value: (row) => csvText(row?.resolved_by),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.resolvedAt'),
      value: (row) => csvText(row?.resolved_at),
    },
    {
      label: t('shipyardPrewarehouse.inboundExceptions.detail.fields.note'),
      value: (row) => csvText(row?.note),
    },
  ];
}

function sourceKindText(value, t) {
  if (!value) return t('shipyardPrewarehouse.inboundExceptions.emptyValue');
  return t(`shipyardPrewarehouse.inboundExceptions.detail.sourceKinds.${value}`, {
    defaultValue: String(value),
  });
}

function hasInboundPageAccess(user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  return Array.isArray(user.allowed_pages) && user.allowed_pages.includes('inbound');
}

function hasWarehouseAccess(user, warehouseId) {
  if (!user || !warehouseId) return false;
  if (user.role === 'ADMIN') return true;
  return Array.isArray(user.warehouse_ids) && user.warehouse_ids.includes(warehouseId);
}

function allowedActionsFor(detail) {
  if (!detail || detail.status !== 'OPEN') return [];
  return TYPE_ACTIONS[detail.type] || [];
}

function candidatesOf(detail) {
  return Array.isArray(detail?.reassign_candidates) ? detail.reassign_candidates : [];
}

function newClientRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `f188-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    + `-${Math.random().toString(36).slice(2)}`;
}

function inboundFailureMessage(data, fallback) {
  const details = data?.details && typeof data.details === 'object' ? data.details : null;
  const errorObject = data?.error && typeof data.error === 'object' ? data.error : null;
  const firstText = (...parts) => parts.find(
    (part) => typeof part === 'string' && part.trim(),
  )?.trim() || '';
  const message = firstText(
    data?.message,
    data?.detail,
    details?.message,
    details?.detail,
    errorObject?.message,
  );
  const reason = firstText(
    data?.reason,
    details?.reason,
    errorObject?.reason,
  );
  const field = firstText(
    data?.field,
    details?.field,
    errorObject?.field,
  );
  const errorCode = typeof data?.error === 'string' ? data.error.trim() : '';
  const headline = message || reason || field || errorCode;
  if (!headline) return fallback;
  const extras = [];
  if (reason && !headline.includes(reason)) extras.push(reason);
  if (field && !headline.includes(field)) extras.push(field);
  return extras.length > 0 ? `${headline}（${extras.join(' / ')}）` : headline;
}

async function readResponseData(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function DetailField({ label, value, mono = false }) {
  return (
    <div className="prewarehouse-detail-field">
      <span className="detail-label">{label}</span>
      <span className={`prewarehouse-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  );
}

function TypeBadge({ type, t }) {
  const code = String(type || 'unknown').toLowerCase();
  return (
    <span className={`prewarehouse-inbound-type is-${code}`}>
      {typeText(type, t)}
    </span>
  );
}

function StatusBadge({ status, t }) {
  const code = String(status || 'unknown').toLowerCase();
  return (
    <span className={`prewarehouse-inbound-status is-${code}`}>
      {statusText(status, t)}
    </span>
  );
}

function SourceReference({ refItem, t }) {
  const fields = [];
  const push = (labelKey, value, mono = false) => {
    if (value === null || value === undefined || value === '') return;
    fields.push(
      <DetailField
        key={labelKey}
        label={t(`shipyardPrewarehouse.inboundExceptions.detail.sourceFields.${labelKey}`)}
        value={value}
        mono={mono}
      />,
    );
  };
  push('sourceKind', sourceKindText(refItem?.source_kind, t));
  if (refItem?.source_kind === 'IMPORT_LINE') {
    push('lineKind', refItem?.line_kind);
    push('lineId', refItem?.line_id, true);
    push('importId', refItem?.import_id, true);
    push('sourceRowNo', refItem?.source_row_no);
    push('deliveryNote', refItem?.delivery_note_no, true);
    push('targetKind', targetKindText(refItem?.target_kind, t));
    push('shipNo', refItem?.ship_no);
    push('object', objectIdentityOf(refItem, t));
    push('materialSpec', textOrDash(refItem?.material_spec, t));
    push('listedQuantity', formatQuantity(refItem?.listed_quantity));
    push('effectiveQuantity', formatQuantity(refItem?.effective_quantity));
  } else if (refItem?.source_kind === 'EXPECTED_TRANSFER') {
    push('transferId', refItem?.transfer_id, true);
    push('kind', resolutionText(refItem?.kind, t));
    push('sourceExceptionId', refItem?.source_exception_id, true);
    push('fromDeliveryNote', refItem?.from_delivery_note_no, true);
    push('toDeliveryNote', refItem?.to_delivery_note_no, true);
    push('quantity', formatQuantity(refItem?.quantity));
    push('createdBy', refItem?.created_by);
    push('createdAt', formatDateTime(refItem?.created_at));
  } else if (refItem?.source_kind === 'MANUAL_EXPECTATION') {
    push('manualExpectationId', refItem?.manual_expectation_id, true);
    push('sourceExceptionId', refItem?.source_exception_id, true);
    push('deliveryNote', refItem?.delivery_note_no, true);
    push('quantity', formatQuantity(refItem?.quantity));
    push('createdBy', refItem?.created_by);
    push('createdAt', formatDateTime(refItem?.created_at));
    push('note', textOrDash(refItem?.note, t));
  } else {
    Object.entries(refItem || {}).forEach(([key, value]) => {
      if (['source_kind', 'target_kind', 'ship_no', 'pallet_no', 'drawing_no',
        'item_name', 'material_spec'].includes(key)) return;
      if (value === null || value === undefined || value === '') return;
      fields.push(
        <DetailField
          key={key}
          label={key}
          value={typeof value === 'object' ? JSON.stringify(value) : String(value)}
          mono
        />,
      );
    });
  }
  return (
    <div className="prewarehouse-inbound-ref" data-testid="inbound-exceptions-source-ref">
      <div className="prewarehouse-inbound-ref-head">
        <strong>{sourceKindText(refItem?.source_kind, t)}</strong>
        <span>{objectIdentityOf(refItem, t)}</span>
      </div>
      <div className="prewarehouse-inbound-ref-grid">{fields}</div>
    </div>
  );
}

function ReceiptReference({ receipt, t }) {
  return (
    <div className="prewarehouse-inbound-ref" data-testid="inbound-exceptions-receipt-ref">
      <div className="prewarehouse-inbound-ref-head">
        <strong>{targetKindText(receipt?.target_kind, t)}</strong>
        <span>{objectIdentityOf(receipt, t)}</span>
      </div>
      <div className="prewarehouse-inbound-ref-grid">
        <DetailField
          label={t('shipyardPrewarehouse.inboundExceptions.detail.receiptFields.receiptId')}
          value={textOrDash(receipt?.receipt_id, t)}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.inboundExceptions.detail.receiptFields.eventId')}
          value={textOrDash(receipt?.event_id, t)}
          mono
        />
        <DetailField
          label={t('shipyardPrewarehouse.inboundExceptions.detail.receiptFields.shipNo')}
          value={textOrDash(receipt?.ship_no, t)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.inboundExceptions.detail.receiptFields.materialSpec')}
          value={textOrDash(receipt?.material_spec, t)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.inboundExceptions.detail.receiptFields.actualQuantity')}
          value={formatQuantity(receipt?.actual_quantity)}
        />
        <DetailField
          label={t('shipyardPrewarehouse.inboundExceptions.detail.receiptFields.actualStorageLocation')}
          value={textOrDash(receipt?.actual_storage_location, t)}
        />
      </div>
    </div>
  );
}

function DetailContent({ detail, canWrite, onOpenAction, t }) {
  const sources = Array.isArray(detail.source_refs) ? detail.source_refs : [];
  const receipts = Array.isArray(detail.receipt_refs) ? detail.receipt_refs : [];
  const candidates = candidatesOf(detail);
  const allowedActions = allowedActionsFor(detail);
  const isOpen = detail.status === 'OPEN';
  const label = (key) => t(`shipyardPrewarehouse.inboundExceptions.detail.fields.${key}`);

  return (
    <div className="prewarehouse-inbound-detail" data-testid="inbound-exceptions-detail-content">
      <section
        className="prewarehouse-detail-section"
        data-testid="inbound-exceptions-detail-summary"
      >
        <div className="prewarehouse-inbound-type-banner">
          <TypeBadge type={detail.type} t={t} />
          <p>
            {t(`shipyardPrewarehouse.inboundExceptions.typeDescriptions.${detail.type}`, {
              defaultValue: typeText(detail.type, t),
            })}
          </p>
        </div>
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.summary')}</h3>
        <div className="prewarehouse-detail-grid">
          <DetailField label={label('exceptionId')} value={textOrDash(detail.exception_id, t)} mono />
          <DetailField label={label('caseId')} value={textOrDash(detail.case_id, t)} mono />
          <DetailField label={label('sessionId')} value={textOrDash(detail.session_id, t)} mono />
          <DetailField label={label('deliveryNote')} value={textOrDash(detail.delivery_note_no, t)} mono />
          <DetailField label={label('type')} value={<TypeBadge type={detail.type} t={t} />} />
          <DetailField label={label('status')} value={<StatusBadge status={detail.status} t={t} />} />
          <DetailField label={label('generatedAt')} value={formatDateTime(detail.generated_at)} />
          <DetailField label={label('targetKind')} value={targetKindText(detail.target_kind, t)} />
          <DetailField label={label('shipNo')} value={textOrDash(detail.ship_no, t)} />
          <DetailField label={label('objectKey')} value={objectIdentityOf(detail, t)} />
          <DetailField label={label('itemName')} value={textOrDash(detail.item_name, t)} />
          <DetailField label={label('materialSpec')} value={textOrDash(detail.material_spec, t)} />
        </div>
      </section>

      <section className="prewarehouse-detail-section">
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.quantities')}</h3>
        <div className="prewarehouse-detail-grid">
          <DetailField
            label={label('expectedQuantity')}
            value={formatQuantity(detail.expected_quantity)}
          />
          <DetailField
            label={label('actualQuantity')}
            value={formatQuantity(detail.actual_quantity)}
          />
          <DetailField
            label={label('differenceQuantity')}
            value={formatQuantity(detail.difference_quantity)}
          />
        </div>
      </section>

      <section className="prewarehouse-detail-section">
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.processing')}</h3>
        <div className="prewarehouse-detail-grid">
          <DetailField label={label('resolution')} value={resolutionText(detail.resolution, t)} />
          <DetailField label={label('resolvedBy')} value={textOrDash(detail.resolved_by, t)} />
          <DetailField label={label('resolvedAt')} value={formatDateTime(detail.resolved_at)} />
          <DetailField
            label={label('sourceDeliveryNote')}
            value={textOrDash(detail.source_delivery_note_no, t)}
          />
          <DetailField
            label={label('targetDeliveryNote')}
            value={textOrDash(detail.target_delivery_note_no, t)}
          />
          <DetailField label={label('note')} value={textOrDash(detail.note, t)} />
        </div>
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="inbound-exceptions-source-refs"
      >
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.sourceRefs')}</h3>
        {sources.length > 0 ? sources.map((refItem, index) => (
          <SourceReference
            key={refItem?.line_id || refItem?.transfer_id || refItem?.manual_expectation_id || index}
            refItem={refItem}
            t={t}
          />
        )) : (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.inboundExceptions.detail.emptySources')}
          </div>
        )}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="inbound-exceptions-receipt-refs"
      >
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.receiptRefs')}</h3>
        {receipts.length > 0 ? receipts.map((receipt, index) => (
          <ReceiptReference
            key={receipt?.receipt_id || index}
            receipt={receipt}
            t={t}
          />
        )) : (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.inboundExceptions.detail.emptyReceipts')}
          </div>
        )}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="inbound-exceptions-transfer"
      >
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.transfer')}</h3>
        {detail.transfer ? (
          <div className="prewarehouse-detail-grid">
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.transferId')}
              value={textOrDash(detail.transfer.transfer_id, t)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.kind')}
              value={resolutionText(detail.transfer.kind, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.sourceExceptionId')}
              value={textOrDash(detail.transfer.source_exception_id, t)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.fromDeliveryNote')}
              value={textOrDash(detail.transfer.from_delivery_note_no, t)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.toDeliveryNote')}
              value={textOrDash(detail.transfer.to_delivery_note_no, t)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.quantity')}
              value={formatQuantity(detail.transfer.quantity)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.createdBy')}
              value={textOrDash(detail.transfer.created_by, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.transferFields.createdAt')}
              value={formatDateTime(detail.transfer.created_at)}
            />
          </div>
        ) : (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.inboundExceptions.detail.noTransfer')}
          </div>
        )}
      </section>

      <section
        className="prewarehouse-detail-section"
        data-testid="inbound-exceptions-return"
      >
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.return')}</h3>
        {detail.return ? (
          <div className="prewarehouse-detail-grid">
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.returnFields.returnId')}
              value={textOrDash(detail.return.return_id, t)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.returnFields.deliveryNote')}
              value={textOrDash(detail.return.delivery_note_no, t)}
              mono
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.returnFields.quantity')}
              value={formatQuantity(detail.return.quantity)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.returnFields.returnedBy')}
              value={textOrDash(detail.return.returned_by, t)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.returnFields.returnedAt')}
              value={formatDateTime(detail.return.returned_at)}
            />
            <DetailField
              label={t('shipyardPrewarehouse.inboundExceptions.detail.returnFields.note')}
              value={textOrDash(detail.return.note, t)}
            />
          </div>
        ) : (
          <div className="prewarehouse-muted">
            {t('shipyardPrewarehouse.inboundExceptions.detail.noReturn')}
          </div>
        )}
      </section>

      {detail.type === 'UNEXPECTED' && isOpen && (
        <section
          className="prewarehouse-detail-section"
          data-testid="inbound-exceptions-reassign-candidates"
        >
          <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.reassignCandidates')}</h3>
          {candidates.length > 0 ? (
            <ul className="prewarehouse-inbound-candidates">
              {candidates.map((candidate) => (
                <li key={candidate.delivery_note_no}>
                  <span className="mono">{candidate.delivery_note_no}</span>
                  <span>
                    {t('shipyardPrewarehouse.inboundExceptions.detail.candidateAvailable', {
                      quantity: formatQuantity(candidate.available_quantity),
                    })}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="prewarehouse-muted" data-testid="inbound-exceptions-no-candidates">
              {t('shipyardPrewarehouse.inboundExceptions.detail.noCandidates')}
            </div>
          )}
        </section>
      )}

      <section
        className="prewarehouse-detail-section"
        data-testid="inbound-exceptions-detail-actions"
      >
        <h3>{t('shipyardPrewarehouse.inboundExceptions.detail.actions')}</h3>
        {isOpen && canWrite && (
          <>
            <p className="prewarehouse-inbound-action-hint">
              {t('shipyardPrewarehouse.inboundExceptions.detail.actionsHint')}
            </p>
            <div className="prewarehouse-inbound-action-buttons">
              {allowedActions.map((action) => {
                const reassignUnavailable = action === 'REASSIGN' && candidates.length === 0;
                return (
                  <button
                    key={action}
                    type="button"
                    className="btn"
                    data-testid={`inbound-exceptions-action-${action}`}
                    disabled={reassignUnavailable}
                    onClick={() => onOpenAction(action)}
                  >
                    {resolutionText(action, t)}
                  </button>
                );
              })}
            </div>
            {detail.type === 'UNEXPECTED' && candidates.length === 0 && (
              <p className="prewarehouse-muted">
                {t('shipyardPrewarehouse.inboundExceptions.detail.noCandidates')}
              </p>
            )}
          </>
        )}
        {isOpen && !canWrite && (
          <p className="prewarehouse-muted" data-testid="inbound-exceptions-readonly-hint">
            {t('shipyardPrewarehouse.inboundExceptions.detail.readOnlyHint')}
          </p>
        )}
        {!isOpen && (
          <p className="prewarehouse-muted" data-testid="inbound-exceptions-processed-hint">
            {t('shipyardPrewarehouse.inboundExceptions.detail.processedHint')}
          </p>
        )}
      </section>
    </div>
  );
}

function ActionDialog({
  action,
  detail,
  candidates,
  t,
  onClose,
  onFieldChange,
  onSubmit,
  actionable,
}) {
  const actionLabel = resolutionText(action.action, t);
  const locked = action.busy || action.payloadLocked || !actionable;
  return (
    <Modal
      title={t('shipyardPrewarehouse.inboundExceptions.dialog.title', { action: actionLabel })}
      onClose={onClose}
      disableClose={action.busy}
      footer={(
        <>
          <button
            type="button"
            className="btn"
            onClick={onClose}
            disabled={action.busy}
          >
            {actionable ? t('common.cancel') : t('common.close')}
          </button>
          {actionable && (
            <button
              type="submit"
              form="prewarehouse-inbound-exception-action-form"
              className="btn btn-primary"
              data-testid="inbound-exceptions-action-submit"
              disabled={action.busy}
            >
              {action.busy
                ? t('shipyardPrewarehouse.inboundExceptions.dialog.submitting')
                : action.payloadLocked
                  ? t('shipyardPrewarehouse.inboundExceptions.dialog.retry')
                  : t('shipyardPrewarehouse.inboundExceptions.dialog.submit')}
            </button>
          )}
        </>
      )}
    >
      <form
        id="prewarehouse-inbound-exception-action-form"
        className="prewarehouse-inbound-action-form"
        onSubmit={onSubmit}
      >
        <div className="prewarehouse-inbound-action-summary" data-testid="inbound-exceptions-action-summary">
          <TypeBadge type={detail.type} t={t} />
          <p><strong>{t('shipyardPrewarehouse.inboundExceptions.dialog.deliveryNote')}</strong>{' '}
            <span className="mono">{textOrDash(detail.delivery_note_no, t)}</span></p>
          <p><strong>{t('shipyardPrewarehouse.inboundExceptions.dialog.object')}</strong>{' '}
            {targetKindText(detail.target_kind, t)} · {objectIdentityOf(detail, t)}
            {' '}· {textOrDash(detail.ship_no, t)}</p>
          <p><strong>{t('shipyardPrewarehouse.inboundExceptions.dialog.quantities')}</strong>{' '}
            {formatQuantity(detail.expected_quantity)}
            {' / '}{formatQuantity(detail.actual_quantity)}
            {' / '}{formatQuantity(detail.difference_quantity)}</p>
          <p className="prewarehouse-inbound-action-description">
            {t(`shipyardPrewarehouse.inboundExceptions.actionDescriptions.${action.action}`, {
              defaultValue: '',
            })}
          </p>
          <p className="prewarehouse-muted">
            {t('shipyardPrewarehouse.inboundExceptions.dialog.quantityFixed')}
          </p>
        </div>

        {action.action === 'RESHIP' && (
          <div className="form-group">
            <label htmlFor="inbound-exception-target-note">
              {t('shipyardPrewarehouse.inboundExceptions.dialog.targetLabel')}
            </label>
            <input
              id="inbound-exception-target-note"
              className="form-input"
              type="text"
              value={action.targetNote}
              onChange={(event) => onFieldChange('targetNote', event.target.value)}
              placeholder={t('shipyardPrewarehouse.inboundExceptions.dialog.targetPlaceholder')}
              disabled={locked}
              maxLength={128}
              aria-invalid={action.invalidField === 'targetNote'}
            />
          </div>
        )}

        {action.action === 'REASSIGN' && (
          <div className="form-group">
            <label htmlFor="inbound-exception-source-note">
              {t('shipyardPrewarehouse.inboundExceptions.dialog.sourceLabel')}
            </label>
            <select
              id="inbound-exception-source-note"
              className="form-select"
              value={action.sourceNote}
              onChange={(event) => onFieldChange('sourceNote', event.target.value)}
              disabled={locked}
              aria-invalid={action.invalidField === 'sourceNote'}
            >
              <option value="">
                {t('shipyardPrewarehouse.inboundExceptions.dialog.sourcePlaceholder')}
              </option>
              {candidates.map((candidate) => (
                <option key={candidate.delivery_note_no} value={candidate.delivery_note_no}>
                  {candidate.delivery_note_no}
                  {' '}
                  ({t('shipyardPrewarehouse.inboundExceptions.detail.candidateAvailable', {
                    quantity: formatQuantity(candidate.available_quantity),
                  })})
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="form-group">
          <label htmlFor="inbound-exception-action-note">
            {t('shipyardPrewarehouse.inboundExceptions.dialog.noteLabel')}
          </label>
          <textarea
            id="inbound-exception-action-note"
            className="form-input prewarehouse-inbound-action-note"
            value={action.note}
            onChange={(event) => onFieldChange('note', event.target.value)}
            placeholder={t('shipyardPrewarehouse.inboundExceptions.dialog.notePlaceholder')}
            disabled={locked}
            maxLength={500}
            aria-invalid={action.invalidField === 'note'}
          />
        </div>

        {action.payloadLocked && (
          <div
            className="shipyard-notice shipyard-notice-warning"
            role="status"
            data-testid="inbound-exceptions-action-lock"
          >
            {t('shipyardPrewarehouse.inboundExceptions.dialog.lockedHint')}
          </div>
        )}

        {!actionable && (
          <div
            className="shipyard-notice shipyard-notice-warning"
            role="status"
            data-testid="inbound-exceptions-action-state-changed"
          >
            {t('shipyardPrewarehouse.inboundExceptions.dialog.errors.stateChanged')}
          </div>
        )}

        {action.error && (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid="inbound-exceptions-action-error"
          >
            {action.error}
          </div>
        )}
      </form>
    </Modal>
  );
}

function PageWithNotice({ children, notice, testId = 'inbound-exceptions-page' }) {
  const { t } = useTranslation();
  return (
    <div className={`shipyard-page prewarehouse-page ${testId}-page`} data-testid={testId}>
      <PageHeader title={t('shipyardPrewarehouse.inboundExceptions.title')} />
      {notice}
      {children}
    </div>
  );
}

export default function ShipyardPrewarehouseInboundExceptions() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { warehouseId } = useWarehouse();

  if (!hasInboundPageAccess(user)) {
    return (
      <PageWithNotice
        notice={(
          <div className="shipyard-notice shipyard-notice-warning" role="alert">
            {t('shipyardPrewarehouse.inboundExceptions.noPermission')}
          </div>
        )}
      />
    );
  }
  if (!warehouseId) {
    return (
      <PageWithNotice
        notice={(
          <div className="shipyard-notice shipyard-notice-warning" role="status">
            {t('shipyardPrewarehouse.warehouseRequired')}
          </div>
        )}
      />
    );
  }
  if (!hasWarehouseAccess(user, warehouseId)) {
    return (
      <PageWithNotice
        notice={(
          <div className="shipyard-notice shipyard-notice-warning" role="alert">
            {t('shipyardPrewarehouse.inboundExceptions.noWarehouseAccess')}
          </div>
        )}
      />
    );
  }
  return <InboundExceptionsContent key={warehouseId} warehouseId={warehouseId} user={user} />;
}

function InboundExceptionsContent({ warehouseId, user }) {
  const { t } = useTranslation();
  const canWrite = INBOUND_WRITE_ROLES.includes(user?.role);
  const { exportState, exporting, runExport } = usePagedCsvExport(t);
  const [statusFilter, setStatusFilter] = useState('OPEN');
  const [typeFilter, setTypeFilter] = useState('');
  const [deliveryDraft, setDeliveryDraft] = useState('');
  const [deliveryFilter, setDeliveryFilter] = useState('');
  const [offset, setOffset] = useState(0);
  const [reloadTick, setReloadTick] = useState(0);
  const [listState, setListState] = useState({
    items: [], total: 0, loading: true, error: '',
  });
  const listGenerationRef = useRef(0);
  const [detailState, setDetailState] = useState(null);
  const detailGenerationRef = useRef(0);
  const [actionState, setActionState] = useState(null);
  const actionSeqRef = useRef(0);
  const actionBusyRef = useRef(false);
  const pendingActionsRef = useRef(new Map());

  useEffect(() => {
    let cancelled = false;
    const requestGeneration = listGenerationRef.current + 1;
    listGenerationRef.current = requestGeneration;
    const params = inboundExceptionsFilterQuery(
      warehouseId,
      statusFilter,
      typeFilter,
      deliveryFilter,
      { limit: LIST_PAGE_SIZE, offset },
    );

    Promise.resolve().then(async () => {
      if (cancelled || listGenerationRef.current !== requestGeneration) return;
      setListState({ items: [], total: 0, loading: true, error: '' });
      try {
        const response = await api.get(`${LIST_PATH}?${params.toString()}`);
        if (cancelled || listGenerationRef.current !== requestGeneration) return;
        if (!response.ok) {
          setListState({
            items: [],
            total: 0,
            loading: false,
            error: t('shipyardPrewarehouse.inboundExceptions.list.loadError'),
          });
          return;
        }
        const data = await response.json();
        if (cancelled || listGenerationRef.current !== requestGeneration) return;
        if (!data || !Array.isArray(data.items)) {
          throw new Error('invalid inbound exception list');
        }
        setListState({
          items: data.items,
          total: Number.isFinite(Number(data.total)) ? Number(data.total) : 0,
          loading: false,
          error: '',
        });
      } catch {
        if (cancelled || listGenerationRef.current !== requestGeneration) return;
        setListState({
          items: [],
          total: 0,
          loading: false,
          error: t('shipyardPrewarehouse.inboundExceptions.list.loadError'),
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [deliveryFilter, offset, reloadTick, statusFilter, t, typeFilter, warehouseId]);

  function exportInboundExceptions() {
    const snapshot = {
      status: statusFilter,
      type: typeFilter,
      deliveryNote: deliveryFilter,
    };
    const columns = buildInboundExceptionsCsvColumns(t);
    runExport((signal) => runPagedCsvExport({
      api,
      path: LIST_PATH,
      params: inboundExceptionsFilterQuery(
        warehouseId,
        snapshot.status,
        snapshot.type,
        snapshot.deliveryNote,
      ),
      itemsKey: 'items',
      columns,
      filenamePrefix: 'prewarehouse-inbound-exceptions',
      signal,
    }));
  }

  useEffect(() => () => {
    listGenerationRef.current += 1;
    detailGenerationRef.current += 1;
    actionSeqRef.current += 1;
  }, []);

  function invalidateAction() {
    actionSeqRef.current += 1;
    setActionState(null);
  }

  function patchAction(action, patch) {
    setActionState((previous) => (
      previous && previous.token === action.token ? { ...previous, ...patch } : previous
    ));
  }

  function isCurrentAction(action) {
    return Boolean(
      action
      && actionSeqRef.current === action.token
      && detailGenerationRef.current === action.generation
      && detailState?.exceptionId === action.exceptionId,
    );
  }

  async function fetchDetail(exceptionId, generation, mode) {
    try {
      const response = await api.get(
        `${LIST_PATH}/${encodeURIComponent(exceptionId)}`,
      );
      if (detailGenerationRef.current !== generation) return { stale: true };
      if (!response.ok) {
        if (mode === 'refresh') {
          setDetailState((previous) => (
            previous && previous.exceptionId === exceptionId
              ? {
                ...previous,
                loading: false,
                refreshError: t('shipyardPrewarehouse.inboundExceptions.detail.refreshError'),
              }
              : previous
          ));
        } else {
          setDetailState({
            exceptionId,
            loading: false,
            error: t('shipyardPrewarehouse.inboundExceptions.detail.loadError'),
            refreshError: '',
            data: null,
          });
        }
        return { ok: false };
      }
      const data = await response.json();
      if (detailGenerationRef.current !== generation) return { stale: true };
      if (!data || data.exception_id !== exceptionId) {
        throw new Error('invalid inbound exception detail');
      }
      setDetailState({
        exceptionId,
        loading: false,
        error: '',
        refreshError: '',
        data,
      });
      return { ok: true, data };
    } catch {
      if (detailGenerationRef.current !== generation) return { stale: true };
      if (mode === 'refresh') {
        setDetailState((previous) => (
          previous && previous.exceptionId === exceptionId
            ? {
              ...previous,
              loading: false,
              refreshError: t('shipyardPrewarehouse.inboundExceptions.detail.refreshError'),
            }
            : previous
        ));
      } else {
        setDetailState({
          exceptionId,
          loading: false,
          error: t('shipyardPrewarehouse.inboundExceptions.detail.loadError'),
          refreshError: '',
          data: null,
        });
      }
      return { ok: false };
    }
  }

  function openDetail(exceptionId) {
    actionSeqRef.current += 1;
    setActionState(null);
    detailGenerationRef.current += 1;
    const generation = detailGenerationRef.current;
    setDetailState({
      exceptionId, loading: true, error: '', refreshError: '', data: null,
    });
    void fetchDetail(exceptionId, generation, 'open');
  }

  function closeDetail() {
    actionSeqRef.current += 1;
    setActionState(null);
    detailGenerationRef.current += 1;
    setDetailState(null);
  }

  function openAction(actionName) {
    const detail = detailState?.data;
    if (
      !canWrite
      || !detail
      || detail.status !== 'OPEN'
      || actionBusyRef.current
      || !allowedActionsFor(detail).includes(actionName)
    ) {
      return;
    }
    const pendingKey = `${detail.exception_id}:${actionName}`;
    const pending = pendingActionsRef.current.get(pendingKey);
    actionSeqRef.current += 1;
    setActionState({
      token: actionSeqRef.current,
      exceptionId: detail.exception_id,
      generation: detailGenerationRef.current,
      action: actionName,
      note: pending?.payload?.note || '',
      targetNote: pending?.payload?.target_delivery_note_no || '',
      sourceNote: pending?.payload?.source_delivery_note_no || '',
      requestKey: pending?.requestKey || '',
      lockedPayload: pending?.payload || null,
      payloadLocked: Boolean(pending),
      busy: false,
      error: '',
      invalidField: '',
    });
  }

  function closeAction() {
    if (actionBusyRef.current) return;
    invalidateAction();
  }

  function updateActionField(field, value) {
    setActionState((previous) => {
      if (!previous || previous.busy || previous.payloadLocked) return previous;
      return {
        ...previous,
        [field]: value,
        error: '',
        invalidField: '',
      };
    });
  }

  function validationError(action, field, messageKey) {
    patchAction(action, {
      error: t(`shipyardPrewarehouse.inboundExceptions.dialog.errors.${messageKey}`),
      invalidField: field,
    });
  }

  function buildPayload(action, detail) {
    if (action.payloadLocked && action.lockedPayload) return action.lockedPayload;
    const note = String(action.note || '').trim();
    if (note.length > 500) {
      validationError(action, 'note', 'noteTooLong');
      return null;
    }
    const payload = {
      client_request_id: action.requestKey || newClientRequestId(),
      action: action.action,
    };
    if (action.action === 'RESHIP') {
      const target = String(action.targetNote || '').trim();
      if (!target) {
        validationError(action, 'targetNote', 'targetRequired');
        return null;
      }
      if (target.length > 128) {
        validationError(action, 'targetNote', 'targetTooLong');
        return null;
      }
      if (target === String(detail.delivery_note_no || '').trim()) {
        validationError(action, 'targetNote', 'targetSame');
        return null;
      }
      payload.target_delivery_note_no = target;
    }
    if (action.action === 'REASSIGN') {
      const source = String(action.sourceNote || '').trim();
      if (!source) {
        validationError(action, 'sourceNote', 'sourceRequired');
        return null;
      }
      if (!candidatesOf(detail).some((candidate) => candidate.delivery_note_no === source)) {
        validationError(action, 'sourceNote', 'sourceInvalid');
        return null;
      }
      payload.source_delivery_note_no = source;
    }
    if (note) payload.note = note;
    return payload;
  }

  async function submitAction(event) {
    event.preventDefault();
    if (actionBusyRef.current) return;
    const action = actionState;
    if (!action || !isCurrentAction(action)) return;
    const detail = detailState?.data;
    if (
      !canWrite
      || !detail
      || detail.exception_id !== action.exceptionId
      || detail.status !== 'OPEN'
      || !allowedActionsFor(detail).includes(action.action)
    ) {
      return;
    }
    const payload = buildPayload(action, detail);
    if (!payload) return;
    const pendingKey = `${action.exceptionId}:${action.action}`;
    actionBusyRef.current = true;
    patchAction(action, { busy: true, error: '', invalidField: '' });
    try {
      const response = await api.post(
        `${LIST_PATH}/${encodeURIComponent(action.exceptionId)}/resolve`,
        payload,
      );
      if (!isCurrentAction(action)) return;
      if (response.ok) {
        const updated = await response.json();
        if (!isCurrentAction(action)) return;
        if (!updated || updated.exception_id !== action.exceptionId) {
          throw new Error('invalid inbound exception resolve response');
        }
        pendingActionsRef.current.delete(pendingKey);
        setDetailState((previous) => (
          previous && previous.exceptionId === action.exceptionId
            ? {
              exceptionId: action.exceptionId,
              loading: false,
              error: '',
              refreshError: '',
              data: updated,
            }
            : previous
        ));
        setReloadTick((value) => value + 1);
        invalidateAction();
        return;
      }
      const failureData = await readResponseData(response);
      if (!isCurrentAction(action)) return;
      const message = inboundFailureMessage(
        failureData,
        t('shipyardPrewarehouse.inboundExceptions.dialog.errors.failed'),
      );
      pendingActionsRef.current.delete(pendingKey);
      setReloadTick((value) => value + 1);
      const refreshed = await fetchDetail(action.exceptionId, action.generation, 'refresh');
      if (!isCurrentAction(action)) return;
      if (
        refreshed?.data
        && (
          refreshed.data.status !== 'OPEN'
          || !allowedActionsFor(refreshed.data).includes(action.action)
        )
      ) {
        patchAction(action, {
          busy: false,
          error: message,
          requestKey: '',
          lockedPayload: null,
          payloadLocked: false,
        });
        return;
      }
      patchAction(action, {
        busy: false,
        error: message,
        requestKey: '',
        lockedPayload: null,
        payloadLocked: false,
      });
    } catch {
      if (!isCurrentAction(action)) return;
      pendingActionsRef.current.set(pendingKey, {
        requestKey: payload.client_request_id,
        payload,
      });
      setReloadTick((value) => value + 1);
      const refreshed = await fetchDetail(action.exceptionId, action.generation, 'refresh');
      if (!isCurrentAction(action)) return;
      if (
        refreshed?.data
        && (
          refreshed.data.status !== 'OPEN'
          || !allowedActionsFor(refreshed.data).includes(action.action)
        )
      ) {
        pendingActionsRef.current.delete(pendingKey);
        patchAction(action, {
          busy: false,
          error: t('shipyardPrewarehouse.inboundExceptions.dialog.errors.stateChanged'),
          requestKey: '',
          lockedPayload: null,
          payloadLocked: false,
        });
        return;
      }
      patchAction(action, {
        busy: false,
        error: t('shipyardPrewarehouse.inboundExceptions.dialog.errors.networkUnknown'),
        requestKey: payload.client_request_id,
        lockedPayload: payload,
        payloadLocked: true,
      });
    } finally {
      actionBusyRef.current = false;
    }
  }

  function selectStatus(nextStatus) {
    if (nextStatus === statusFilter) return;
    setStatusFilter(nextStatus);
    setOffset(0);
  }

  function submitDeliveryFilter(event) {
    event.preventDefault();
    setDeliveryFilter(deliveryDraft.trim());
    setOffset(0);
  }

  function clearFilters() {
    setTypeFilter('');
    setDeliveryDraft('');
    setDeliveryFilter('');
    setOffset(0);
  }

  const detail = detailState?.data;
  const columns = [
    {
      key: 'delivery_note_no',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.deliveryNote'),
      render: (row) => <span className="mono">{textOrDash(row.delivery_note_no, t)}</span>,
    },
    {
      key: 'type',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.type'),
      render: (row) => <TypeBadge type={row.type} t={t} />,
    },
    {
      key: 'object',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.object'),
      render: (row) => (
        <span className="prewarehouse-inbound-list-cell">
          <span>{targetKindText(row.target_kind, t)} · {objectIdentityOf(row, t)}</span>
          <span className="prewarehouse-muted">{textOrDash(row.ship_no, t)}</span>
        </span>
      ),
    },
    {
      key: 'item_material',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.itemMaterial'),
      render: (row) => (
        <span className="prewarehouse-inbound-list-cell">
          <span>{textOrDash(row.item_name, t)}</span>
          <span className="prewarehouse-muted">{textOrDash(row.material_spec, t)}</span>
        </span>
      ),
    },
    {
      key: 'expected_quantity',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.expected'),
      mono: true,
      render: (row) => formatQuantity(row.expected_quantity),
    },
    {
      key: 'actual_quantity',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.actual'),
      mono: true,
      render: (row) => formatQuantity(row.actual_quantity),
    },
    {
      key: 'difference_quantity',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.difference'),
      mono: true,
      render: (row) => formatQuantity(row.difference_quantity),
    },
    {
      key: 'status',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.status'),
      render: (row) => <StatusBadge status={row.status} t={t} />,
    },
    {
      key: 'generated_at',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.generatedAt'),
      render: (row) => formatDateTime(row.generated_at),
    },
    {
      key: 'resolution',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.resolution'),
      render: (row) => resolutionText(row.resolution, t),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.inboundExceptions.list.columns.actions'),
      render: (row) => (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => openDetail(row.exception_id)}
        >
          {t('shipyardPrewarehouse.inboundExceptions.list.viewDetail')}
        </button>
      ),
    },
  ];

  const hasExtraFilter = Boolean(typeFilter || deliveryFilter);
  let emptyMessage = t('shipyardPrewarehouse.inboundExceptions.list.emptyOpen');
  if (hasExtraFilter) {
    emptyMessage = t('shipyardPrewarehouse.inboundExceptions.list.emptyFiltered');
  } else if (statusFilter === 'PROCESSED') {
    emptyMessage = t('shipyardPrewarehouse.inboundExceptions.list.emptyProcessed');
  }
  const page = Math.floor(offset / LIST_PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(listState.total / LIST_PAGE_SIZE));

  return (
    <div
      className="shipyard-page prewarehouse-page prewarehouse-inbound-exceptions-page"
      data-testid="inbound-exceptions-page"
    >
      <PageHeader title={t('shipyardPrewarehouse.inboundExceptions.title')}>
        <PrewarehouseCsvExportButton
          exporting={exporting}
          onClick={exportInboundExceptions}
          testId="inbound-exceptions-export"
        />
        <button
          type="button"
          className="btn"
          onClick={() => setReloadTick((value) => value + 1)}
          disabled={listState.loading}
        >
          {listState.loading
            ? t('common.loading')
            : t('shipyardPrewarehouse.refresh')}
        </button>
      </PageHeader>

      <PrewarehouseCsvExportFeedback
        state={exportState}
        testId="inbound-exceptions-export-feedback"
      />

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

      <section className="settings-section">
        <div className="shipyard-section-heading">
          <div>
            <h3>{t('shipyardPrewarehouse.inboundExceptions.list.title')}</h3>
            <p className="settings-note">
              {t('shipyardPrewarehouse.inboundExceptions.list.note')}
            </p>
          </div>
        </div>

        <div className="prewarehouse-inbound-status-tabs" role="group"
          aria-label={t('shipyardPrewarehouse.inboundExceptions.filters.statusLabel')}
        >
          {['OPEN', 'PROCESSED'].map((status) => (
            <button
              key={status}
              type="button"
              className={`btn${statusFilter === status ? ' btn-primary' : ''}`}
              aria-pressed={statusFilter === status}
              data-testid={`inbound-exceptions-status-${status}`}
              onClick={() => selectStatus(status)}
            >
              {statusText(status, t)}
            </button>
          ))}
        </div>

        <div className="prewarehouse-outbound-filter prewarehouse-inbound-filter">
          <label htmlFor="inbound-exceptions-type-filter">
            <span>{t('shipyardPrewarehouse.inboundExceptions.filters.typeLabel')}</span>
            <select
              id="inbound-exceptions-type-filter"
              className="form-select"
              value={typeFilter}
              onChange={(event) => {
                setTypeFilter(event.target.value);
                setOffset(0);
              }}
            >
              <option value="">{t('shipyardPrewarehouse.inboundExceptions.filters.allTypes')}</option>
              {EXCEPTION_TYPES.map((type) => (
                <option key={type} value={type}>{typeText(type, t)}</option>
              ))}
            </select>
          </label>
          <form className="prewarehouse-inbound-delivery-filter" onSubmit={submitDeliveryFilter}>
            <label htmlFor="inbound-exceptions-delivery-filter">
              <span>{t('shipyardPrewarehouse.inboundExceptions.filters.deliveryNoteLabel')}</span>
              <input
                id="inbound-exceptions-delivery-filter"
                className="form-input"
                type="text"
                value={deliveryDraft}
                onChange={(event) => setDeliveryDraft(event.target.value)}
                placeholder={t('shipyardPrewarehouse.inboundExceptions.filters.deliveryNotePlaceholder')}
                maxLength={128}
              />
            </label>
            <button type="submit" className="btn prewarehouse-inbound-apply-filter">
              {t('shipyardPrewarehouse.inboundExceptions.filters.apply')}
            </button>
            {hasExtraFilter && (
              <button
                type="button"
                className="btn prewarehouse-inbound-apply-filter"
                onClick={clearFilters}
              >
                {t('shipyardPrewarehouse.inboundExceptions.filters.clear')}
              </button>
            )}
          </form>
        </div>

        {listState.loading && (
          <div
            className="prewarehouse-empty"
            role="status"
            data-testid="inbound-exceptions-loading"
          >
            {t('shipyardPrewarehouse.inboundExceptions.list.loading')}
          </div>
        )}

        {!listState.loading && !listState.error && (
          <div className="prewarehouse-inbound-list">
            <DataTable
              columns={columns}
              data={listState.items}
              rowKey="exception_id"
              emptyMessage={emptyMessage}
              pagination={listState.total > 0
                ? { page, pages, total: listState.total }
                : null}
              onPageChange={(nextPage) => setOffset((nextPage - 1) * LIST_PAGE_SIZE)}
              exportable={false}
            />
          </div>
        )}
      </section>

      {detailState && (
        <Modal
          title={t('shipyardPrewarehouse.inboundExceptions.detail.title')}
          onClose={closeDetail}
          size="wide"
          footer={(
            <button type="button" className="btn" onClick={closeDetail}>
              {t('common.close')}
            </button>
          )}
        >
          <div data-testid="inbound-exceptions-detail">
            {detailState.loading && (
              <div className="prewarehouse-empty" role="status">
                {t('shipyardPrewarehouse.inboundExceptions.detail.loading')}
              </div>
            )}
            {detailState.error && (
              <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
                <span>{detailState.error}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openDetail(detailState.exceptionId)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {detailState.refreshError && detail && (
              <div className="shipyard-notice shipyard-notice-error" role="alert">
                <span>{detailState.refreshError}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => openDetail(detailState.exceptionId)}
                >
                  {t('common.retry')}
                </button>
              </div>
            )}
            {detail && (
              <DetailContent
                detail={detail}
                canWrite={canWrite}
                onOpenAction={openAction}
                t={t}
              />
            )}
          </div>
        </Modal>
      )}

      {actionState && detail && detail.exception_id === actionState.exceptionId && (
        <ActionDialog
          action={actionState}
          detail={detail}
          candidates={candidatesOf(detail)}
          t={t}
          onClose={closeAction}
          onFieldChange={updateActionField}
          onSubmit={submitAction}
          actionable={detail.status === 'OPEN'
            && allowedActionsFor(detail).includes(actionState.action)}
        />
      )}
    </div>
  );
}

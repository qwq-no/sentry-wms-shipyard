import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import Modal from './Modal.jsx';
import { formatQuantity } from '../utils/shipyardDisplay.js';

const REASON_MAX_CODE_POINTS = 500;
const QUANTITY_PATTERN = /^\d+(\.\d{1,3})?$/;

// Backend contract for POST /shipyard/inbound/tickets/<id>/quarantine (B88).
// The raw backend `error` text is never rendered.
const ERROR_KEY_BY_CODE = {
  quarantine_quantity_invalid: 'shipyardInventory.quarantine.create.errors.quantityExceeds',
  quarantine_would_empty_ticket: 'shipyardInventory.quarantine.create.errors.wouldEmpty',
  quarantine_zone_missing: 'shipyardInventory.quarantine.create.errors.zoneMissing',
  ticket_not_found: 'shipyardInventory.quarantine.create.errors.notFound',
  role_forbidden: 'shipyardInventory.quarantine.create.errors.forbidden',
};

// B88: split an IN_STOCK/PARTIAL ticket into a new QUARANTINED ticket. The
// backend remains the only judge of quantity, status and zone configuration;
// the local checks only keep obvious mistakes from producing a request.
export default function QuarantineCreateModal({
  ticket,
  onClose,
  onCreated,
}) {
  const { t } = useTranslation();
  const [quantity, setQuantity] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    if (busy) return;

    const quantityText = quantity.trim();
    if (!quantityText) {
      setError(t('shipyardInventory.quarantine.create.errors.quantityRequired'));
      return;
    }
    if (!QUANTITY_PATTERN.test(quantityText)) {
      setError(t('shipyardInventory.quarantine.create.errors.quantityInvalid'));
      return;
    }
    const wanted = Number(quantityText);
    const onHand = Number(ticket.on_hand_quantity);
    if (!Number.isFinite(wanted) || wanted <= 0) {
      setError(t('shipyardInventory.quarantine.create.errors.quantityInvalid'));
      return;
    }
    if (Number.isFinite(onHand) && wanted > onHand) {
      setError(t('shipyardInventory.quarantine.create.errors.quantityExceeds'));
      return;
    }
    if (Number.isFinite(onHand) && wanted >= onHand) {
      setError(t('shipyardInventory.quarantine.create.errors.wouldEmpty'));
      return;
    }

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setError(t('shipyardInventory.quarantine.create.errors.reasonRequired'));
      return;
    }
    if (Array.from(trimmedReason).length > REASON_MAX_CODE_POINTS) {
      setError(t('shipyardInventory.quarantine.errors.reasonTooLong'));
      return;
    }

    setBusy(true);
    setError('');
    try {
      const response = await api.post(
        `/shipyard/inbound/tickets/${encodeURIComponent(ticket.ticket_id)}/quarantine`,
        { quantity: wanted, reason: trimmedReason },
      );
      if (!response?.ok) {
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        const key = data?.error ? ERROR_KEY_BY_CODE[data.error] : null;
        setError(key
          ? t(key)
          : response?.status === 403
            ? t('shipyardInventory.quarantine.create.errors.forbidden')
            : t('shipyardInventory.quarantine.create.errors.generic'));
        return;
      }
      const data = await response.json();
      onCreated(data);
    } catch {
      setError(t('shipyardInventory.quarantine.create.errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={t('shipyardInventory.quarantine.create.title', { ticketNo: ticket.ticket_no })}
      onClose={busy ? undefined : onClose}
      footer={(
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            form="quarantine-create-form"
            className="btn btn-primary"
            disabled={busy}
          >
            {busy
              ? t('shipyardInventory.quarantine.submitting')
              : t('shipyardInventory.quarantine.create.submit')}
          </button>
        </>
      )}
    >
      <form id="quarantine-create-form" onSubmit={handleSubmit}>
        <p style={{ marginTop: 0 }}>
          {t('shipyardInventory.quarantine.create.note')}
        </p>

        <div className="detail-grid detail-grid-2col">
          <span className="detail-label">
            {t('shipyardInventory.quarantine.create.ticketNo')}
          </span>
          <span className="mono">{ticket.ticket_no}</span>
          <span className="detail-label">
            {t('shipyardInventory.quarantine.create.onHand')}
          </span>
          <span>{formatQuantity(ticket.on_hand_quantity)}</span>
        </div>

        {error && (
          <div role="alert" className="form-error">
            {error}
          </div>
        )}

        <label>
          <span>{t('shipyardInventory.quarantine.create.quantity')}</span>
          <input
            type="number"
            min="0"
            step="0.001"
            className="form-input"
            aria-label={t('shipyardInventory.quarantine.create.quantity')}
            placeholder={t('shipyardInventory.quarantine.create.quantityPlaceholder')}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </label>

        <label>
          <span>{t('shipyardInventory.quarantine.create.reason')}</span>
          <textarea
            className="form-input"
            aria-label={t('shipyardInventory.quarantine.create.reason')}
            placeholder={t('shipyardInventory.quarantine.create.reasonPlaceholder')}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      </form>
    </Modal>
  );
}

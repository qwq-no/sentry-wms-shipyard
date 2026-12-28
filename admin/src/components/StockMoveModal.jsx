import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import { formatQuantity } from '../utils/shipyardDisplay.js';
import {
  STOCK_MOVE_LOCATION_MAX,
  STOCK_MOVE_NOTE_MAX,
  buildStockMovePayload,
  stockMovePath,
} from '../utils/shipyardStockMoves.js';
import Modal from './Modal.jsx';

export default function StockMoveModal({
  object,
  identityText,
  typeText,
  specifications,
  currentLocationsText,
  onCancel,
  onMoved,
  onRefresh,
  onAccessDenied,
}) {
  const { t } = useTranslation();
  const [toLocation, setToLocation] = useState('');
  const [note, setNote] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  function fieldErrorText(field, code) {
    const max = field === 'to_location' ? STOCK_MOVE_LOCATION_MAX : STOCK_MOVE_NOTE_MAX;
    return t(`shipyardPrewarehouse.locations.move.validation.${field}.${code}`, { max });
  }

  async function submit(event) {
    event.preventDefault();
    if (savingRef.current) return;
    setSubmitError('');
    const built = buildStockMovePayload(toLocation, note);
    if (!built.ok) {
      setFieldErrors(built.fieldErrors);
      return;
    }
    setFieldErrors({});
    savingRef.current = true;
    setSaving(true);
    let finished = false;
    try {
      const response = await api.post(stockMovePath(object.object_id), built.payload);
      const data = await response.json().catch(() => null);
      if (!mountedRef.current) return;
      if (response.status === 401 || response.status === 403) {
        finished = true;
        onAccessDenied?.(response.status);
        return;
      }
      if (!response.ok) {
        const code = data?.error;
        if (response.status === 409 && code === 'SAME_LOCATION') {
          setSubmitError(t('shipyardPrewarehouse.locations.move.errors.sameLocation'));
          onRefresh?.(object.object_id);
        } else if (response.status === 409 && code === 'NO_REMAINING_STOCK') {
          setSubmitError(t('shipyardPrewarehouse.locations.move.errors.noRemaining'));
        } else if (response.status === 404) {
          setSubmitError(t('shipyardPrewarehouse.locations.move.errors.notFound'));
        } else if (response.status === 422) {
          const field = data?.field;
          if (field === 'to_location' || field === 'note') {
            setFieldErrors({ [field]: 'invalid' });
          } else {
            setSubmitError(t('shipyardPrewarehouse.locations.move.errors.invalid'));
          }
        } else {
          setSubmitError(t('shipyardPrewarehouse.locations.move.errors.generic'));
        }
        return;
      }
      const move = data?.move;
      if (!move || typeof move !== 'object' || typeof move.to_location !== 'string'
        || !Array.isArray(move.from_locations)) {
        setSubmitError(t('shipyardPrewarehouse.locations.move.errors.generic'));
        return;
      }
      finished = true;
      onMoved?.(move);
    } catch {
      if (mountedRef.current) {
        setSubmitError(t('shipyardPrewarehouse.locations.move.errors.network'));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current && !finished) setSaving(false);
    }
  }

  const specs = Array.isArray(specifications) ? specifications : [];
  const targetErrorId = fieldErrors.to_location ? 'prewarehouse-move-target-error' : undefined;
  const noteErrorId = fieldErrors.note ? 'prewarehouse-move-note-error' : undefined;

  return (
    <Modal
      title={t('shipyardPrewarehouse.locations.move.title')}
      onClose={saving ? undefined : onCancel}
      disableClose={saving}
      footer={(
        <>
          <button
            type="button"
            className="btn"
            onClick={onCancel}
            disabled={saving}
            data-testid="prewarehouse-move-cancel"
          >
            {t('shipyardPrewarehouse.locations.move.cancel')}
          </button>
          <button
            type="submit"
            form="prewarehouse-move-form"
            className="btn btn-primary"
            disabled={saving}
            data-testid="prewarehouse-move-submit"
          >
            {saving
              ? t('shipyardPrewarehouse.locations.move.submitting')
              : t('shipyardPrewarehouse.locations.move.submit')}
          </button>
        </>
      )}
    >
      <form
        id="prewarehouse-move-form"
        className="prewarehouse-move-form"
        data-testid="prewarehouse-move-form"
        onSubmit={submit}
        noValidate
      >
        <p className="prewarehouse-move-whole-note">
          {t('shipyardPrewarehouse.locations.move.wholeObjectNote')}
        </p>
        <div className="prewarehouse-detail-grid">
          <div className="prewarehouse-detail-field">
            <span className="detail-label">
              {t('shipyardPrewarehouse.locations.detail.fields.shipNo')}
            </span>
            <span className="prewarehouse-detail-value mono">
              {object?.ship_no === null || object?.ship_no === undefined || object?.ship_no === ''
                ? '—' : String(object.ship_no)}
            </span>
          </div>
          <div className="prewarehouse-detail-field">
            <span className="detail-label">
              {t('shipyardPrewarehouse.locations.detail.fields.objectType')}
            </span>
            <span className="prewarehouse-detail-value">{typeText}</span>
          </div>
          <div className="prewarehouse-detail-field">
            <span className="detail-label">
              {t('shipyardPrewarehouse.locations.detail.fields.identity')}
            </span>
            <span className="prewarehouse-detail-value">{identityText}</span>
          </div>
          <div className="prewarehouse-detail-field">
            <span className="detail-label">
              {t('shipyardPrewarehouse.locations.move.currentLocation')}
            </span>
            <span className="prewarehouse-detail-value" data-testid="prewarehouse-move-current">
              {currentLocationsText}
            </span>
          </div>
        </div>

        <section className="prewarehouse-move-specs">
          <h3>{t('shipyardPrewarehouse.locations.move.specsTitle')}</h3>
          {specs.length === 0 ? (
            <span className="prewarehouse-muted">
              {t('shipyardPrewarehouse.locations.detail.specificationsEmpty')}
            </span>
          ) : (
            <div className="prewarehouse-move-spec-lines">
              {specs.map((spec, index) => (
                <div
                  key={`${spec?.material_spec ?? '__empty__'}:${index}`}
                  className="prewarehouse-move-spec-line"
                  data-testid="prewarehouse-move-spec"
                >
                  <span className="prewarehouse-instock-spec-name">
                    {spec?.material_spec === null || spec?.material_spec === undefined
                      || String(spec.material_spec).trim() === ''
                      ? t('shipyardPrewarehouse.locations.detail.emptySpec')
                      : String(spec.material_spec)}
                  </span>
                  <span className="mono">
                    {t('shipyardPrewarehouse.locations.move.specRatio', {
                      remaining: formatQuantity(spec?.remaining_quantity),
                      actual: formatQuantity(spec?.actual_quantity),
                    })}
                  </span>
                  <span className={`prewarehouse-stock-status is-${String(spec?.stock_status || 'unknown').toLowerCase()}`}>
                    {spec?.stock_status
                      ? t(`shipyardPrewarehouse.locations.stockStatuses.${spec.stock_status}`, {
                        defaultValue: String(spec.stock_status),
                      })
                      : '—'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="prewarehouse-move-fields">
          <label className="prewarehouse-move-field" htmlFor="prewarehouse-move-target">
            <span>
              {t('shipyardPrewarehouse.locations.move.targetLabel')}
              {' '}
              <span className="prewarehouse-move-required">*</span>
            </span>
            <input
              id="prewarehouse-move-target"
              name="to_location"
              className="form-input"
              value={toLocation}
              onChange={(event) => {
                setToLocation(event.target.value);
                if (fieldErrors.to_location) {
                  setFieldErrors((current) => ({ ...current, to_location: undefined }));
                }
              }}
              placeholder={t('shipyardPrewarehouse.locations.move.targetPlaceholder')}
              autoComplete="off"
              aria-invalid={Boolean(fieldErrors.to_location)}
              aria-describedby={targetErrorId}
              disabled={saving}
            />
            {fieldErrors.to_location && (
              <span
                id="prewarehouse-move-target-error"
                className="prewarehouse-move-error"
                role="alert"
              >
                {fieldErrorText('to_location', fieldErrors.to_location)}
              </span>
            )}
          </label>
          <label className="prewarehouse-move-field" htmlFor="prewarehouse-move-note">
            <span>{t('shipyardPrewarehouse.locations.move.noteLabel')}</span>
            <textarea
              id="prewarehouse-move-note"
              name="note"
              className="form-input"
              rows={3}
              maxLength={STOCK_MOVE_NOTE_MAX}
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
                if (fieldErrors.note) {
                  setFieldErrors((current) => ({ ...current, note: undefined }));
                }
              }}
              placeholder={t('shipyardPrewarehouse.locations.move.notePlaceholder')}
              aria-invalid={Boolean(fieldErrors.note)}
              aria-describedby={noteErrorId}
              disabled={saving}
            />
            {fieldErrors.note && (
              <span
                id="prewarehouse-move-note-error"
                className="prewarehouse-move-error"
                role="alert"
              >
                {fieldErrorText('note', fieldErrors.note)}
              </span>
            )}
          </label>
        </div>
        {submitError && (
          <div
            className="shipyard-notice shipyard-notice-error prewarehouse-move-submit-error"
            role="alert"
            data-testid="prewarehouse-move-error"
          >
            {submitError}
          </div>
        )}
      </form>
    </Modal>
  );
}

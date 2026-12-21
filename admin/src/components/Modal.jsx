// onBack is optional. When supplied, a back arrow renders in the header's
// top-left and the title shifts right to make room. Used by the SO modal's
// Related Records tab, where clicking a related record swaps the modal's
// contents in place and the operator needs a way back to where they
// started. Omitting it renders exactly what every other caller renders.
import { useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';

// Track mounted dialogs in mount order so Escape closes only the top-most one.
// A child dialog (for example a confirmation opened from a detail modal) must
// not take its parent down with it.
const openModals = [];

export default function Modal({
  title,
  onClose,
  children,
  footer,
  size,
  onBack,
  backLabel,
  disableClose = false,
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const disableCloseRef = useRef(disableClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    disableCloseRef.current = disableClose;
  }, [disableClose]);

  function requestClose() {
    if (!disableCloseRef.current) onClose?.();
  }

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    openModals.push(titleId);
    return () => {
      const index = openModals.lastIndexOf(titleId);
      if (index >= 0) openModals.splice(index, 1);
    };
  }, [titleId]);

  useEffect(() => {
    function handleKeyDown(event) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (openModals[openModals.length - 1] !== titleId) return;
      if (disableCloseRef.current) return;
      const close = onCloseRef.current;
      if (!close) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [titleId]);

  const className = size ? `modal modal-${size}` : 'modal';
  const backText = backLabel
    ? t('common.backTo', { target: backLabel })
    : t('common.back');
  return (
    <div className="modal-overlay" onClick={requestClose}>
      <div
        className={className}
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          {onBack && (
            <button
              type="button"
              className="modal-back"
              onClick={onBack}
              aria-label={backText}
              title={backText}
              data-testid="modal-back"
            >
              &#8592;
            </button>
          )}
          <h2 id={titleId}>{title}</h2>
          <button
            type="button"
            className="modal-close"
            onClick={requestClose}
            aria-label={typeof title === 'string'
              ? `${t('common.close')} ${title}`
              : t('common.close')}
            disabled={!onClose || disableClose}
          >
            &times;
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  );
}

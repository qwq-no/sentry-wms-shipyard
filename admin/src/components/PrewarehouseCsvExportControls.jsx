import { useTranslation } from 'react-i18next';

export function PrewarehouseCsvExportButton({ exporting, onClick, testId }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="btn"
      onClick={onClick}
      disabled={exporting}
      data-testid={testId}
    >
      {exporting
        ? t('shipyardPrewarehouse.csvExport.busy')
        : t('shipyardPrewarehouse.csvExport.action')}
    </button>
  );
}

export function PrewarehouseCsvExportFeedback({ state, testId }) {
  if (!state || state.status === 'idle') return null;
  const className = state.status === 'error'
    ? 'shipyard-notice shipyard-notice-error'
    : (state.status === 'success'
      ? 'shipyard-notice shipyard-notice-success'
      : 'shipyard-notice');
  return (
    <div
      className={className}
      role={state.status === 'error' ? 'alert' : 'status'}
      data-testid={testId}
    >
      <span>{state.message}</span>
    </div>
  );
}

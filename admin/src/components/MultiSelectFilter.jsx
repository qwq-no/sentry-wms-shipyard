import { useEffect, useRef, useState } from 'react';

// F231 classic column filter: one dropdown per column, options come from the
// backend filter-options endpoint. Values inside a column are OR-ed, different
// columns are AND-ed by the caller (repeated query parameters).
export default function MultiSelectFilter({
  id,
  label,
  options,
  selected,
  onChange,
  testId,
  disabled = false,
  loading = false,
  loadingText = '',
  emptyText = '',
  clearText = '',
  formatOption = (value) => value,
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const selectedValues = Array.isArray(selected) ? selected : [];
  const optionValues = Array.isArray(options) ? options : [];
  // Keep a stale selected value visible so the operator can always uncheck it.
  const mergedOptions = [
    ...optionValues,
    ...selectedValues.filter((value) => !optionValues.includes(value)),
  ];

  useEffect(() => {
    if (!open) return undefined;
    function onMouseDown(event) {
      if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
    }
    function onKeyDown(event) {
      if (event.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  function toggle(value) {
    const next = selectedValues.includes(value)
      ? selectedValues.filter((item) => item !== value)
      : [...selectedValues, value];
    onChange(next);
  }

  return (
    <div className="multi-select-filter" ref={rootRef} data-testid={testId}>
      <button
        type="button"
        id={id}
        className={`multi-select-filter-button${selectedValues.length > 0 ? ' has-value' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled || loading}
        onClick={() => setOpen((value) => !value)}
        data-testid={`${testId}-button`}
      >
        <span className="multi-select-filter-label">{label}</span>
        {selectedValues.length > 0 && (
          <span className="multi-select-filter-count" data-testid={`${testId}-count`}>
            {selectedValues.length}
          </span>
        )}
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div
          className="multi-select-filter-menu"
          role="listbox"
          aria-multiselectable="true"
          aria-label={label}
          data-testid={`${testId}-menu`}
        >
          {loading && (
            <p className="multi-select-filter-note" role="status">{loadingText}</p>
          )}
          {!loading && mergedOptions.length === 0 && (
            <p className="multi-select-filter-note" data-testid={`${testId}-empty`}>
              {emptyText}
            </p>
          )}
          {!loading && mergedOptions.map((option) => {
            const text = formatOption(option);
            const checked = selectedValues.includes(option);
            return (
              <label className="multi-select-filter-option" key={option}>
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggle(option)}
                  data-testid={`${testId}-option-${option}`}
                  aria-label={text}
                />
                <span title={text}>{text}</span>
              </label>
            );
          })}
          <button
            type="button"
            className="btn btn-sm multi-select-filter-clear"
            disabled={selectedValues.length === 0}
            onClick={() => onChange([])}
            data-testid={`${testId}-clear`}
          >
            {clearText}
          </button>
        </div>
      )}
    </div>
  );
}

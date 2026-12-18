// Display-only quantity formatting for piece counts. The API keeps returning
// decimal strings such as "12.000"; the UI drops meaningless trailing zeros
// while preserving real decimals, and never coerces unknown values to zero.
function formatQuantity(value, empty = '—') {
  if (value === null || value === undefined) return empty;
  if (typeof value === 'number' && !Number.isFinite(value)) return empty;
  const text = String(value).trim();
  if (!text) return empty;
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [whole, fraction = ''] = unsigned.split('.');
  const trimmedFraction = fraction.replace(/0+$/, '');
  const trimmedWhole = whole.replace(/^0+(?=\d)/, '');
  const body = trimmedFraction
    ? `${trimmedWhole}.${trimmedFraction}`
    : trimmedWhole;
  return negative && body !== '0' ? `-${body}` : body;
}

module.exports = { formatQuantity };

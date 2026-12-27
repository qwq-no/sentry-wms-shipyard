// Display-only helpers for the shipyard admin. Backend contracts keep their
// decimal strings ("6.000"); the UI drops only trailing zero padding so piece
// counts read as integers while meaningful decimals survive.
export function formatQuantity(value, empty = '—') {
  if (value === null || value === undefined || value === '') return empty;
  const text = String(value).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return text;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [whole, fraction = ''] = unsigned.split('.');
  const trimmedFraction = fraction.replace(/0+$/, '');
  const trimmedWhole = whole.replace(/^0+(?=\d)/, '');
  const body = trimmedFraction ? `${trimmedWhole}.${trimmedFraction}` : trimmedWhole;
  return negative && body !== '0' ? `-${body}` : body;
}

export function formatDateTime(value) {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

// Ticket status labels come from the shipyard inventory status dictionary.
// Unknown codes fall back to the raw code, never hidden.
export function ticketStatusLabel(t, code) {
  if (code === null || code === undefined || code === '') return '—';
  return t(`shipyardInventory.statusOptions.${code}`, { defaultValue: String(code) });
}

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

// CSV export keeps the exact decimal value but drops meaningless trailing
// zeros (5.0000 -> 5, 2.5000 -> 2.5). Only plain decimal fields are touched;
// empty cells stay empty and non-numeric text is never altered.
export function formatQuantityCsvField(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (text === '' || !/^-?\d+(?:\.\d+)?$/.test(text)) return String(value);
  return formatQuantity(text, '');
}

function parseCsvRecords(text) {
  const records = [];
  let record = [];
  let field = '';
  let inQuotes = false;
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (inQuotes) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
        } else {
          inQuotes = false;
          index += 1;
        }
      } else {
        field += ch;
        index += 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      index += 1;
    } else if (ch === ',') {
      record.push(field);
      field = '';
      index += 1;
    } else if (ch === '\r' || ch === '\n') {
      record.push(field);
      field = '';
      records.push(record);
      record = [];
      if (ch === '\r' && text[index + 1] === '\n') index += 2;
      else index += 1;
    } else {
      field += ch;
      index += 1;
    }
  }
  if (field !== '' || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

function escapeCsvField(value) {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

// Normalize selected CSV columns (0-based indexes) without rounding. Returns
// the original text untouched when none of those columns has a trailing zero
// to drop, so callers do not rewrite unrelated exports.
export function normalizeCsvQuantityColumns(csvText, indexes = []) {
  const text = String(csvText ?? '');
  if (!text || !Array.isArray(indexes) || indexes.length === 0) return text;
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = /\r?\n$/.test(body);
  const records = parseCsvRecords(body);
  if (records.length === 0) return text;
  const columns = new Set(indexes);
  const maxColumns = records.reduce((max, record) => Math.max(max, record.length), 0);
  if (![...columns].some((column) => column < maxColumns)) return text;
  let changed = false;
  const normalized = records.map((record, rowIndex) => record.map((value, columnIndex) => {
    if (rowIndex === 0 || !columns.has(columnIndex)) return value;
    const next = formatQuantityCsvField(value);
    if (next !== value) changed = true;
    return next;
  }));
  if (!changed) return text;
  const serialized = normalized
    .map((record) => record.map(escapeCsvField).join(','))
    .join(eol) + (trailingNewline ? eol : '');
  return `${hasBom ? '\uFEFF' : ''}${serialized}`;
}

function decodeCsvBytes(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (source.length >= 3 && source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf) {
    // Blob.text()/TextDecoder strip a UTF-8 BOM by default; exports must keep it.
    return `\uFEFF${new TextDecoder('utf-8').decode(source.subarray(3))}`;
  }
  return new TextDecoder('utf-8').decode(source);
}

export async function readBlobText(blob) {
  if (blob && typeof blob.arrayBuffer === 'function') {
    return decodeCsvBytes(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(decodeCsvBytes(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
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

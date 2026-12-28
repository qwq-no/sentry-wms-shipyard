export const STOCK_MOVE_LOCATION_MAX = 255;
export const STOCK_MOVE_NOTE_MAX = 500;
export const STOCK_MOVE_WRITE_ROLES = ['ADMIN', 'SHIPYARD_MANAGER', 'RECEIVER'];

export function stockMovePath(objectId) {
  return `/shipyard/prewarehouse/in-stock-objects/${encodeURIComponent(objectId)}/moves`;
}

export function canReadInStock(user) {
  if (!user) return false;
  if (user.role === 'ADMIN') return true;
  const allowedPages = Array.isArray(user.allowed_pages) ? user.allowed_pages : [];
  return allowedPages.includes('inbound');
}

// ADMIN is allowed by the existing role rule; the other roles also need the
// incoming page permission. VIEWER/OUTBOUND may read but never move stock.
export function canMoveInStock(user) {
  return canReadInStock(user) && STOCK_MOVE_WRITE_ROLES.includes(user?.role);
}

// Keep validation local so the form stays usable without the server and so
// server error text is never shown. The payload only carries the two
// documented fields; an empty note is omitted.
export function buildStockMovePayload(rawLocation, rawNote) {
  const fieldErrors = {};
  const toLocation = typeof rawLocation === 'string' ? rawLocation.trim() : '';
  const note = typeof rawNote === 'string' ? rawNote.trim() : '';

  if (!toLocation) {
    fieldErrors.to_location = 'required';
  } else if (toLocation.length > STOCK_MOVE_LOCATION_MAX) {
    fieldErrors.to_location = 'tooLong';
  } else if (toLocation.includes('\0')) {
    fieldErrors.to_location = 'nul';
  }
  if (note.length > STOCK_MOVE_NOTE_MAX) {
    fieldErrors.note = 'tooLong';
  } else if (note.includes('\0')) {
    fieldErrors.note = 'nul';
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }
  return {
    ok: true,
    fieldErrors: {},
    payload: note ? { to_location: toLocation, note } : { to_location: toLocation },
  };
}

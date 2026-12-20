const EXCEPTION_PHOTO_FIELDS = {
  PALLET: 'physical_photo_id',
  AREA: 'area_photo_id',
  EXCEPTION: 'note_photo_id',
};

function buildOutboundException(item) {
  const photos = item.photos || {};
  const body = {
    tag_suffix: item.suffix,
    reason: item.reason,
  };
  for (const [kind, field] of Object.entries(EXCEPTION_PHOTO_FIELDS)) {
    body[field] = photos[kind] ? photos[kind].photo_id : null;
  }
  return body;
}

function buildOutboundConfirmation(
  idempotencyKey,
  evidence,
  deviceId,
  exceptions = [],
) {
  const body = {
    idempotency_key: idempotencyKey,
    client_device_id: deviceId,
    pallets: evidence.map((item) => ({
      tag_suffix: item.suffix,
      label_recognition_id: item.recognition.recognition_id,
      photo_id: item.photo.photo_id,
    })),
  };
  const released = Array.isArray(exceptions) ? exceptions : [];
  if (released.length) {
    // B50: an empty list leaves the key absent, so callers that never release
    // a pallet keep the pre-B50 byte-identical body.
    body.exceptions = released.map(buildOutboundException);
  }
  return body;
}

module.exports = {
  buildOutboundConfirmation,
};

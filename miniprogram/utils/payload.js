function buildOutboundConfirmation(idempotencyKey, evidence, deviceId) {
  return {
    idempotency_key: idempotencyKey,
    client_device_id: deviceId,
    pallets: evidence.map((item) => ({
      tag_suffix: item.suffix,
      label_recognition_id: item.recognition.recognition_id,
      photo_id: item.photo.photo_id,
    })),
  };
}

function buildReceiptConfirmation({
  idempotencyKey,
  quantity,
  evidence,
  differenceReason,
  deviceId,
  splits,
}) {
  const body = {
    idempotency_key: idempotencyKey,
    received_quantity: Number(quantity),
    client_device_id: deviceId,
    pallets: evidence.map((item) => ({
      tag_suffix: item.suffix,
      label_recognition_id: item.recognition.recognition_id,
      photo_id: item.photo.photo_id,
    })),
  };
  if (differenceReason) body.difference_reason = differenceReason;
  const groups = Array.isArray(splits) ? splits : [];
  if (groups.length) {
    // B40: no split groups at all means the key stays absent, so the body is
    // byte-identical to the pre-split payload.
    body.splits = groups.map((group) => ({
      bin_id: Number(group.bin_id),
      tag_suffixes: (group.tag_suffixes || []).slice(),
      reason: group.reason,
    }));
  }
  return body;
}

module.exports = {
  buildOutboundConfirmation,
  buildReceiptConfirmation,
};

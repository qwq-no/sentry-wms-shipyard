const test = require('node:test');
const assert = require('node:assert/strict');

const { buildOutboundConfirmation } = require('../utils/payload');

test('outbound confirmation requires every local evidence item', () => {
  const body = buildOutboundConfirmation(
    'outbound-1',
    [
      {
        suffix: '1-1',
        recognition: { recognition_id: 'recognition-1' },
        photo: { photo_id: 'photo-1' },
      },
      {
        suffix: '1-2',
        recognition: { recognition_id: 'recognition-2' },
        photo: { photo_id: 'photo-2' },
      },
    ],
    'WX-1',
  );

  assert.equal(body.pallets.length, 2);
  assert.deepEqual(
    body.pallets.map((item) => item.photo_id),
    ['photo-1', 'photo-2'],
  );
  assert.deepEqual(
    body.pallets.map((item) => item.label_recognition_id),
    ['recognition-1', 'recognition-2'],
  );
});

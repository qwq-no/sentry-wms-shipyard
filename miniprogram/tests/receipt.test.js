const test = require('node:test');
const assert = require('node:assert/strict');

const {
  expectedSuffixText,
  nextSuffixText,
  notInPalletPlanText,
  receiptPlanErrorText,
  remainingQuantity,
  scanProgress,
  validateReceiptDraft,
} = require('../utils/receipt');

function ticket(overrides = {}) {
  return {
    declared_quantity: '4.000',
    received_quantity: '0.000',
    expected_pallet_count: 2,
    pallet_count: 0,
    ...overrides,
  };
}

test('allows a genuine short receipt with fewer pallets and a reason', () => {
  const result = validateReceiptDraft({
    ticket: ticket(),
    scans: [{ suffix: '1-1' }],
    quantity: '2',
    differenceReason: '少 2 件，余货明天补到',
  });

  assert.equal(result.ok, true);
  assert.equal(result.progress.registered, 1);
  assert.equal(result.progress.remaining, 1);
});

test('requires every pallet when the whole ticket quantity arrives', () => {
  const result = validateReceiptDraft({
    ticket: ticket(),
    scans: [{ suffix: '1-1' }],
    quantity: '4',
    differenceReason: '',
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /托盘尚未齐套/);
});

test('uses the remaining quantity on a follow-up receipt', () => {
  const partial = ticket({
    received_quantity: '2.000',
    pallet_count: 1,
  });
  assert.equal(remainingQuantity(partial), 2);
  assert.equal(scanProgress(partial, []).text, '1 / 2 托');

  const result = validateReceiptDraft({
    ticket: partial,
    scans: [{ suffix: '1-2' }],
    quantity: '2',
    differenceReason: '',
  });

  assert.equal(result.ok, true);
});

test('rejects more quantity than remains without inventing a reason', () => {
  const result = validateReceiptDraft({
    ticket: ticket({ received_quantity: '3.000' }),
    scans: [{ suffix: '1-2' }],
    quantity: '2',
    differenceReason: '',
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /剩余应收 1/);
});

test('shows the planned suffixes and which ones this session has not scanned', () => {
  const progress = scanProgress(
    ticket({ expected_tag_suffixes: ['1-1', '1-2'] }),
    [{ suffix: '1-1' }],
  );

  assert.equal(progress.text, '1 / 2 托 · 预计后缀 1-1、1-2');
  assert.deepEqual(progress.unscannedSuffixes, ['1-2']);
  assert.equal(nextSuffixText(progress), '还差 1 托 · 本次未扫 1-2');
  assert.equal(expectedSuffixText(ticket({ expected_tag_suffixes: ['1-1', '1-2'] })), '1-1、1-2');
  assert.equal(expectedSuffixText(ticket({ expected_tag_suffixes: [] })), '未配置');
});

test('keeps the old progress and next hint when no suffix plan is configured', () => {
  const progress = scanProgress(
    ticket({ expected_tag_suffixes: [] }),
    [{ suffix: '1-1' }],
  );

  assert.equal(progress.text, '1 / 2 托');
  assert.deepEqual(progress.expectedSuffixes, []);
  assert.equal(nextSuffixText(progress), '还差 1 托');
});

test('describes a suffix outside the pallet plan without coercing an array', () => {
  assert.equal(
    notInPalletPlanText({
      field: 'tag_suffix',
      reason: 'NOT_IN_PALLET_PLAN',
      actual: '1-3',
      expected: ['1-1', '1-2'],
    }),
    '托盘后缀 1-3 不在本票预计清单内（预计 1-1、1-2）',
  );
});

test('turns confirmation suffix details into readable missing and unexpected lists', () => {
  assert.equal(
    receiptPlanErrorText({
      missing_tag_suffixes: ['1-2'],
      unexpected_tag_suffixes: ['1-3'],
    }),
    '缺少预计后缀：1-2\n清单外后缀：1-3',
  );
  assert.equal(receiptPlanErrorText({ missing_tag_suffixes: [], unexpected_tag_suffixes: [] }), '');
  assert.equal(receiptPlanErrorText({ message: '没有后缀详情' }), '');
});

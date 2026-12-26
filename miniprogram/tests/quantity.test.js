const test = require('node:test');
const assert = require('node:assert/strict');
const { formatQuantity } = require('../utils/quantity');

test('formatQuantity drops only meaningless trailing zeros', () => {
  assert.equal(formatQuantity('12.000'), '12');
  assert.equal(formatQuantity('5.500'), '5.5');
  assert.equal(formatQuantity('12.050'), '12.05');
  assert.equal(formatQuantity('0.000'), '0');
  assert.equal(formatQuantity('-0.000'), '0');
  assert.equal(formatQuantity('-2.000'), '-2');
  assert.equal(formatQuantity(7), '7');
  assert.equal(formatQuantity('00012.000'), '12');
  assert.equal(formatQuantity('ABC-01'), 'ABC-01');
  assert.equal(formatQuantity('未配置'), '未配置');
  assert.equal(formatQuantity(null), '—');
  assert.equal(formatQuantity(undefined), '—');
  assert.equal(formatQuantity(NaN), '—');
  assert.equal(formatQuantity(Infinity), '—');
  assert.equal(formatQuantity(''), '—');
  assert.equal(formatQuantity('', ''), '');
});

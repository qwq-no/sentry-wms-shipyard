import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../i18n/index.js';
import { formatQuantity, ticketStatusLabel } from '../utils/shipyardDisplay.js';

describe('shipyard display helpers', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('formats decimal quantity strings as integers when the value is whole', () => {
    expect(formatQuantity('6.000')).toBe('6');
    expect(formatQuantity('1000.000')).toBe('1000');
    expect(formatQuantity('0.000')).toBe('0');
    expect(formatQuantity('-0.000')).toBe('0');
    expect(formatQuantity('-2.000')).toBe('-2');
    expect(formatQuantity(7)).toBe('7');
  });

  it('keeps meaningful decimals and non-piece text untouched', () => {
    expect(formatQuantity('12.500')).toBe('12.5');
    expect(formatQuantity('4.250')).toBe('4.25');
    expect(formatQuantity('ABC-01')).toBe('ABC-01');
  });

  it('uses an em dash for missing values and respects an explicit fallback', () => {
    expect(formatQuantity(null)).toBe('—');
    expect(formatQuantity(undefined)).toBe('—');
    expect(formatQuantity('')).toBe('—');
    expect(formatQuantity('', '')).toBe('');
  });

  it('maps known ticket statuses to readable labels and keeps unknown codes', () => {
    expect(ticketStatusLabel(i18n.t, 'IN_STOCK')).toBe('在库');
    expect(ticketStatusLabel(i18n.t, 'QUARANTINED')).toBe('隔离待检');
    expect(ticketStatusLabel(i18n.t, 'UNKNOWN_CODE')).toBe('UNKNOWN_CODE');
    expect(ticketStatusLabel(i18n.t, null)).toBe('—');
  });

  it('uses English labels when the active language is English', async () => {
    await i18n.changeLanguage('en');
    expect(ticketStatusLabel(i18n.t, 'IN_STOCK')).toBe('In stock');
    expect(ticketStatusLabel(i18n.t, 'QUARANTINED')).toBe('Quarantine pending inspection');
  });
});

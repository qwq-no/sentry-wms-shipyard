import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../i18n/index.js';
import {
  formatQuantity,
  formatQuantityCsvField,
  normalizeCsvQuantityColumns,
  ticketStatusLabel,
} from '../utils/shipyardDisplay.js';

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
    expect(ticketStatusLabel(i18n.t, 'PARTIAL')).toBe('部分到货');
    expect(ticketStatusLabel(i18n.t, 'UNKNOWN_CODE')).toBe('UNKNOWN_CODE');
    expect(ticketStatusLabel(i18n.t, null)).toBe('—');
  });

  it('uses English labels when the active language is English', async () => {
    await i18n.changeLanguage('en');
    expect(ticketStatusLabel(i18n.t, 'IN_STOCK')).toBe('In stock');
    expect(ticketStatusLabel(i18n.t, 'PARTIAL')).toBe('Partially received');
  });

  it('formats CSV quantity fields without rounding and preserves empty/non-numeric cells', () => {
    expect(formatQuantityCsvField('5.0000')).toBe('5');
    expect(formatQuantityCsvField('36.0000')).toBe('36');
    expect(formatQuantityCsvField('2.5000')).toBe('2.5');
    expect(formatQuantityCsvField('0.0000')).toBe('0');
    expect(formatQuantityCsvField('-0.0000')).toBe('0');
    expect(formatQuantityCsvField('')).toBe('');
    expect(formatQuantityCsvField('—')).toBe('—');
    expect(formatQuantityCsvField('12.3456789000')).toBe('12.3456789');
  });

  it('normalizes only the requested CSV columns, keeping BOM, CRLF, quotes and other columns', () => {
    const csv = '\uFEFF仓库ID,对象ID,实收数量,剩余数量,备注\r\n'
      + '1,obj-with,5.0000,2.5000,"hello, ""ship""\r\nnext"\r\n';
    const normalized = normalizeCsvQuantityColumns(csv, [2, 3]);
    expect(normalized.charCodeAt(0)).toBe(0xfeff);
    expect(normalized).toBe(
      '\uFEFF仓库ID,对象ID,实收数量,剩余数量,备注\r\n'
      + '1,obj-with,5,2.5,"hello, ""ship""\r\nnext"\r\n',
    );
  });

  it('leaves a CSV untouched when quantity columns are absent or already normalized', () => {
    const short = '仓库ID,对象ID\n1,row\n';
    expect(normalizeCsvQuantityColumns(short, [8, 9, 10, 11])).toBe(short);
    const already = 'a,b,c\n1,2,3\n';
    expect(normalizeCsvQuantityColumns(already, [1, 2])).toBe(already);
    expect(normalizeCsvQuantityColumns('', [1])).toBe('');
    expect(normalizeCsvQuantityColumns(already, [])).toBe(already);
  });
});

import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = fs.readFileSync('src/App.css', 'utf8');

function columnWidths(selectorPattern) {
  return [...css.matchAll(selectorPattern)].map((match) => ({
    column: Number(match[1]),
    width: Number(match[2]),
  }));
}

describe('F231 精简主表固定布局、无横向滚动样式', () => {
  it('日需主表 8 列、table-layout: fixed、包裹容器 overflow-x: visible', () => {
    expect(css).toMatch(/\.daily-needs-page \.daily-needs-table-wrap\s*\{[^}]*overflow-x:\s*visible/s);
    expect(css).toMatch(/\.daily-needs-page table\.daily-needs-main-table\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*table-layout:\s*fixed/s);
    const widths = columnWidths(/\.daily-needs-main-table th:nth-child\((\d+)\) \{ width: (\d+)%; \}/g);
    expect(widths.map((item) => item.column)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(widths.reduce((sum, item) => sum + item.width, 0)).toBe(100);
    expect(css).not.toMatch(/table\.daily-needs-inline-table/);
  });

  it('在库主表 8 列、table-layout: fixed、包裹容器 overflow-x: visible', () => {
    expect(css).toMatch(/\.prewarehouse-instock-list \.data-table-wrapper\s*\{[^}]*overflow-x:\s*visible/s);
    expect(css).toMatch(/\.prewarehouse-instock-list \.data-table\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*table-layout:\s*fixed/s);
    const widths = columnWidths(/\.prewarehouse-instock-list \.data-table th:nth-child\((\d+)\) \{ width: (\d+)%; \}/g);
    expect(widths.map((item) => item.column)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(widths.reduce((sum, item) => sum + item.width, 0)).toBe(100);
    expect(css).toMatch(/\.prewarehouse-cell-ellipsis\s*\{[^}]*text-overflow:\s*ellipsis/s);
  });
});

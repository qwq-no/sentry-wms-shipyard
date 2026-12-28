import { describe, expect, it, vi } from 'vitest';
import {
  CsvExportError,
  buildCsv,
  buildCsvFilename,
  collectPagedRows,
  csvCell,
  csvExportErrorMessageKey,
  csvExportErrorKindFromStatus,
  fetchCsvExportPage,
  formatCsvTimestamp,
  runPagedCsvExport,
} from '../utils/prewarehouseCsvExport.js';

function okJson(data, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    json: () => Promise.resolve(data),
  });
}

function errorJson(status) {
  return Promise.resolve({
    ok: false,
    status,
    json: () => Promise.resolve({ error: 'server-secret-text' }),
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function readBlobText(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

describe('CSV content', () => {
  const columns = [
    { label: '名称', value: (row) => row.name },
    { label: '数量', numeric: true, value: (row) => row.qty },
    { label: '备注', value: (row) => row.note },
  ];

  it('输出 UTF-8 BOM、CRLF、RFC4180 转义/引号/换行/空值，数值原样精确输出', () => {
    const csv = buildCsv(columns, [
      { name: 'a,b', qty: '10.0000', note: 'line1\nline2' },
      { name: 'quote"x', qty: '-10.0000', note: null },
      { name: '=SUM(A1)', qty: '12345678901234567890.123456789', note: '' },
    ]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('名称,数量,备注');
    expect(lines[1]).toBe('"a,b",10.0000,"line1\nline2"');
    expect(lines[2]).toBe('"quote""x",-10.0000,');
    expect(lines[3]).toBe("'=SUM(A1),12345678901234567890.123456789,");
  });

  it('空结果与空值只输出表头/空字符串，嵌套对象不会被写成 [object Object]', () => {
    expect(buildCsv(columns, []).slice(1)).toBe('名称,数量,备注\r\n');
    const csv = buildCsv(columns, [{ name: null, qty: undefined, note: '' }]);
    expect(csv.slice(1).split('\r\n')[1]).toBe(',,');
    expect(() => buildCsv([{ label: '对象', value: () => ({ a: 1 }) }], [{}]))
      .toThrow(CsvExportError);
    expect(() => csvCell(['a'])).toThrow(CsvExportError);
  });

  it('文本公式前缀被安全处理（= + - @ 制表符/回车），合法负数与数字不破坏', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+cmd')).toBe("'+cmd");
    expect(csvCell('-cmd')).toBe("'-cmd");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    expect(csvCell('\rcmd')).toBe("\"'\rcmd\"");
    expect(csvCell('-10.0000', { numeric: true })).toBe('-10.0000');
    expect(csvCell(-3.5, { numeric: true })).toBe('-3.5');
    expect(csvCell('0.0000', { numeric: true })).toBe('0.0000');
    // 伪装进数值列的非数字文本仍按文本做公式防护
    expect(csvCell('=1+1', { numeric: true })).toBe("'=1+1");
    expect(csvCell('@SUM(A1)', { numeric: true })).toBe("'@SUM(A1)");
  });
});

describe('文件名与错误分类', () => {
  it('固定前缀 + 本地安全时间戳 + .csv，非法前缀字符被清理', () => {
    const now = new Date(2026, 11, 28, 9, 5, 7);
    expect(formatCsvTimestamp(now)).toBe('20261228-090507');
    expect(buildCsvFilename('prewarehouse-outbound-orders', now))
      .toBe('prewarehouse-outbound-orders-20261228-090507.csv');
    expect(buildCsvFilename('bad/prefix name', now)).toBe('bad-prefix-name-20261228-090507.csv');
    expect(buildCsvFilename('', now)).toBe('prewarehouse-export-20261228-090507.csv');
    expect(buildCsvFilename('x', new Date('invalid'))).toBe('x-00000000-000000.csv');
  });

  it('HTTP 状态/错误类型映射到本地文案 key', () => {
    expect(csvExportErrorKindFromStatus(401)).toBe('unauthorized');
    expect(csvExportErrorKindFromStatus(403)).toBe('forbidden');
    expect(csvExportErrorKindFromStatus(404)).toBe('notFound');
    expect(csvExportErrorKindFromStatus(409)).toBe('conflict');
    expect(csvExportErrorKindFromStatus(422)).toBe('invalid');
    expect(csvExportErrorKindFromStatus(500)).toBe('server');
    expect(csvExportErrorKindFromStatus(503)).toBe('server');
    expect(csvExportErrorKindFromStatus(418)).toBe('failed');
    expect(csvExportErrorMessageKey(new CsvExportError('changed'))).toBe('changed');
    expect(csvExportErrorMessageKey(new CsvExportError('tooManyPages'))).toBe('tooManyPages');
    expect(csvExportErrorMessageKey(new CsvExportError('tooManyPages'))).toBe('tooManyPages');
    expect(csvExportErrorMessageKey(new Error('boom'))).toBe('failed');
  });
});

describe('分页拉全', () => {
  it('按 offset 顺序拉完所有页，页码上限 200，末页不足也收齐', async () => {
    const all = Array.from({ length: 450 }, (_, index) => ({ id: index }));
    const fetchPage = vi.fn(async ({ limit, offset }) => okPage(all.slice(offset, offset + limit), all.length));
    const rows = await collectPagedRows({ fetchPage });
    expect(rows).toHaveLength(450);
    expect(rows[0]).toEqual({ id: 0 });
    expect(rows[449]).toEqual({ id: 449 });
    expect(fetchPage.mock.calls.map(([args]) => [args.limit, args.offset]))
      .toEqual([[200, 0], [200, 200], [200, 400]]);
  });

  it('total=0 只请求一次并返回空数组（只导出表头，不无限翻页）', async () => {
    const fetchPage = vi.fn(async () => ({ items: [], total: 0 }));
    await expect(collectPagedRows({ fetchPage })).resolves.toEqual([]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('pageSize 请求被钳制到 200；total 变小/变大、短页、条数溢出都判为数据变化', async () => {
    const seen = [];
    await collectPagedRows({
      pageSize: 999,
      fetchPage: async ({ limit, offset }) => {
        seen.push([limit, offset]);
        return { items: Array.from({ length: limit }, (_, index) => index + offset), total: limit };
      },
    });
    expect(seen).toEqual([[200, 0]]);

    await expect(collectPagedRows({
      fetchPage: async () => ({ items: [{ id: 0 }], total: 1 }),
    })).resolves.toHaveLength(1);

    await expect(collectPagedRows({
      fetchPage: async () => ({ items: [1, 2], total: 3 }),
    })).rejects.toMatchObject({ kind: 'changed' });

    let call = 0;
    await expect(collectPagedRows({
      fetchPage: async () => {
        call += 1;
        if (call === 1) return { items: Array.from({ length: 200 }, (_, i) => i), total: 450 };
        return { items: Array.from({ length: 200 }, (_, i) => i), total: 451 };
      },
    })).rejects.toMatchObject({ kind: 'changed' });

    call = 0;
    await expect(collectPagedRows({
      fetchPage: async () => {
        call += 1;
        if (call === 1) return { items: Array.from({ length: 200 }, (_, i) => i), total: 450 };
        return { items: Array.from({ length: 50 }, (_, i) => i), total: 450 };
      },
    })).rejects.toMatchObject({ kind: 'changed' });

    await expect(collectPagedRows({
      fetchPage: async () => ({ items: [1, 2], total: 1 }),
    })).rejects.toMatchObject({ kind: 'changed' });
  });

  it('非法响应（items 非数组/条数超 limit/total 非负整数）判为 invalidResponse', async () => {
    const cases = [
      { items: null, total: 0 },
      { items: {}, total: 0 },
      { items: [], total: -1 },
      { items: [], total: 'abc' },
      { items: [], total: null },
      { items: [], total: 1.5 },
      { items: [1, 2, 3], total: 3 },
    ];
    for (const page of cases) {
      const limit = page.items?.length > 1 ? 2 : 200;
      await expect(collectPagedRows({
        pageSize: limit,
        fetchPage: async () => page,
      })).rejects.toMatchObject({ kind: 'invalidResponse' });
    }
  });

  it('超过合理页数上限抛出 tooManyPages，不继续请求', async () => {
    const fetchPage = vi.fn(async ({ offset }) => ({
      items: [offset, offset + 1],
      total: 10,
    }));
    await expect(collectPagedRows({ fetchPage, pageSize: 2, maxPages: 2 }))
      .rejects.toMatchObject({ kind: 'tooManyPages' });
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('已取消的 signal 不发请求；中途取消抛出 AbortError', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const never = vi.fn();
    await expect(collectPagedRows({ fetchPage: never, signal: preAborted.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(never).not.toHaveBeenCalled();

    const controller = new AbortController();
    const pending = deferred();
    const fetchPage = vi.fn(() => (fetchPage.mock.calls.length === 1
      ? Promise.resolve({ items: Array.from({ length: 200 }, (_, i) => i), total: 400 })
      : pending.promise));
    const promise = collectPagedRows({ fetchPage, signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

function okPage(items, total) {
  return { items, total };
}

describe('分页请求与响应', () => {
  it('复用筛选参数并追加 limit/offset，带取消信号与 no-store', async () => {
    const api = { get: vi.fn(() => okJson({ items: [{ id: 1 }], total: 1 })) };
    const params = new URLSearchParams();
    params.set('warehouse_id', '1');
    params.set('q', '船号');
    const signal = new AbortController().signal;
    const page = await fetchCsvExportPage({
      api,
      path: '/shipyard/prewarehouse/daily-needs',
      params,
      itemsKey: 'items',
      limit: 200,
      offset: 400,
      signal,
    });
    expect(page).toEqual({ items: [{ id: 1 }], total: 1 });
    const [url, options] = api.get.mock.calls[0];
    expect(url).toBe(
      '/shipyard/prewarehouse/daily-needs?warehouse_id=1&q=%E8%88%B9%E5%8F%B7&limit=200&offset=400',
    );
    expect(options).toEqual({ signal, cache: 'no-store' });
  });

  it('HTTP 状态映射为本地错误类别；不回显服务端原文', async () => {
    const cases = [
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [409, 'conflict'],
      [422, 'invalid'],
      [500, 'server'],
      [418, 'failed'],
    ];
    for (const [status, kind] of cases) {
      const api = { get: vi.fn(() => errorJson(status)) };
      await expect(fetchCsvExportPage({
        api,
        path: '/x',
        params: {},
        itemsKey: 'items',
        limit: 200,
        offset: 0,
      })).rejects.toMatchObject({ kind, status });
    }
  });

  it('网络异常→network；响应 JSON 非法→invalidResponse；取消→AbortError', async () => {
    await expect(fetchCsvExportPage({
      api: { get: vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))) },
      path: '/x',
      params: {},
      itemsKey: 'items',
      limit: 200,
      offset: 0,
    })).rejects.toMatchObject({ kind: 'network' });

    await expect(fetchCsvExportPage({
      api: {
        get: vi.fn(() => Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError('bad json')),
        })),
      },
      path: '/x',
      params: {},
      itemsKey: 'items',
      limit: 200,
      offset: 0,
    })).rejects.toMatchObject({ kind: 'invalidResponse' });

    const controller = new AbortController();
    const pending = deferred();
    const promise = fetchCsvExportPage({
      api: { get: vi.fn(() => pending.promise) },
      path: '/x',
      params: {},
      itemsKey: 'items',
      limit: 200,
      offset: 0,
      signal: controller.signal,
    });
    controller.abort();
    pending.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('一次导出任务', () => {
  it('全部页成功后只触发一次下载，带 BOM/CRLF 与安全文件名；空结果仅表头', async () => {
    const all = [
      { name: '甲,一', qty: '1.0000' },
      { name: '乙', qty: '-2.5000' },
      { name: '丙', qty: '3.0000' },
    ];
    const api = {
      get: vi.fn((url) => {
        const query = new URL(url, 'http://localhost').searchParams;
        const limit = Number(query.get('limit'));
        const offset = Number(query.get('offset'));
        return okJson({
          items: all.slice(offset, offset + limit),
          total: all.length,
        });
      }),
    };
    const trigger = vi.fn();
    const now = new Date(2026, 11, 28, 9, 5, 7);
    const result = await runPagedCsvExport({
      api,
      path: '/x',
      params: { warehouse_id: '1' },
      itemsKey: 'items',
      columns: [
        { label: '名称', value: (row) => row.name },
        { label: '数量', numeric: true, value: (row) => row.qty },
      ],
      filenamePrefix: 'prewarehouse-test',
      now,
      pageSize: 2,
      triggerDownload: trigger,
    });
    expect(result).toEqual({ filename: 'prewarehouse-test-20261228-090507.csv', rowCount: 3 });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(trigger).toHaveBeenCalledTimes(1);
    const [blob, filename] = trigger.mock.calls[0];
    expect(filename).toBe('prewarehouse-test-20261228-090507.csv');
    expect(blob.type).toContain('text/csv');
    const text = await readBlobText(blob);
    expect(text).toContain('名称,数量\r\n"甲,一",1.0000\r\n乙,-2.5000\r\n丙,3.0000\r\n');

    trigger.mockClear();
    const emptyApi = {
      get: vi.fn(() => okJson({ items: [], total: 0 })),
    };
    await expect(runPagedCsvExport({
      api: emptyApi,
      path: '/x',
      params: {},
      itemsKey: 'items',
      columns: [{ label: '名称', value: (row) => row.name }],
      filenamePrefix: 'prewarehouse-empty',
      now,
      triggerDownload: trigger,
    })).resolves.toEqual({ filename: 'prewarehouse-empty-20261228-090507.csv', rowCount: 0 });
    expect(emptyApi.get).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledTimes(1);
    const emptyText = await readBlobText(trigger.mock.calls[0][0]);
    // FileReader strips the UTF-8 BOM when decoding; buildCsv tests assert the BOM itself.
    expect(emptyText.trim()).toBe('名称');
  });

  it('任一页失败整体失败且不下载半截文件', async () => {
    let call = 0;
    const api = {
      get: vi.fn(() => {
        call += 1;
        if (call === 1) {
          return okJson({ items: Array.from({ length: 200 }, (_, i) => ({ name: `n${i}` })), total: 400 });
        }
        return errorJson(500);
      }),
    };
    const trigger = vi.fn();
    await expect(runPagedCsvExport({
      api,
      path: '/x',
      params: {},
      itemsKey: 'items',
      columns: [{ label: '名称', value: (row) => row.name }],
      filenamePrefix: 'prewarehouse-test',
      triggerDownload: trigger,
    })).rejects.toMatchObject({ kind: 'server' });
    expect(trigger).not.toHaveBeenCalled();
  });
});

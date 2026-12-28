import { download } from '../api';
import { t, errorText } from '../app';

export type Format = 'csv' | 'json' | 'txt';

// Interpret both dates in the browser's local timezone and submit Unix seconds.
export function timeRange(range: string, start: string, end: string) {
  const query: { from_ts?: number; to_ts?: number } = {};
  if (range === 'today') query.from_ts = new Date().setHours(0, 0, 0, 0) / 1000;
  else if (range === 'custom') {
    if (start) query.from_ts = Math.floor(Date.parse(start) / 1000);
    if (end) query.to_ts = Math.floor(Date.parse(end) / 1000);
    if ((query.from_ts ?? 0) > (query.to_ts ?? Infinity)) throw new Error(t('请检查起止时间', 'Invalid date range'));
  } else if (Number(range) > 0) query.from_ts = Math.floor(Date.now() / 1000) - Number(range) * 86400;
  return query;
}

// Quote all cells and prevent imported request data from being evaluated as a formula.
function cell(input: unknown) {
  const value = input && typeof input === 'object' ? JSON.stringify(input) : String(input ?? '');
  return '"' + (/^\s*[=+@-]/.test(value) ? "'" : '') + value.replaceAll('"', '""') + '"';
}

// Use a fixed field order for spreadsheet exports, including an empty result.
export function fileText(rows: object[], format: Format, columns: string[]) {
  if (format === 'json') return JSON.stringify(rows, null, 2);
  if (format === 'txt') return rows.map((r) => ('raw' in r ? r.raw : JSON.stringify(r))).join('\n');
  return (
    '\uFEFF' +
    [columns.join(','), ...rows.map((row) => columns.map((k) => cell(Reflect.get(row, k))).join(','))].join('\r\n')
  );
}

// The server builds archives from all retained segments independently of the current page.
export async function archive(runtime: boolean) {
  await download('/api/admin/logs/export-full', {
    method: 'POST',
    query: { runtime_only: runtime },
    body: {},
    timeout: 180000,
  });
}

// Show denied clipboard requests in the dialog that initiated the copy.
export async function copyRecord(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return t('已复制', 'Copied');
  } catch (e) {
    const message = navigator.clipboard ? errorText(e) : t('请手动复制或使用 HTTPS', 'Copy manually or use HTTPS');
    return message;
  }
}

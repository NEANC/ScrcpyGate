import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Logs from '../../src/admin/Logs.vue';
import LogStorage from '../../src/admin/LogStorage.vue';
import { fileText, timeRange } from '../../src/admin/logfiles';

it('protects exported spreadsheet cells and validates range ordering', () => {
  expect(fileText([{ name: '  =2+2', ip: 'one,"two"' }], 'csv', ['name', 'ip'])).toContain('"\'  =2+2","one,""two"""');
  expect(() => timeRange('custom', '2026-02-01', '2026-01-01')).toThrow();
  expect(timeRange('all', '', '')).toEqual({});
});

it('uses the event deep link outside the current audit page, and paginates with the original filters', async () => {
  history.replaceState(null, '', '/logs?event_id=debug-id');
  const f = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/debug-id'))
      return Response.json({ event: { event_id: 'debug-id', action: 'login_success', outcome: 'success' } });
    if (path.endsWith('/facets')) return Response.json({ actors: [], devices: [] });
    return Response.json({ logs: [], page: { total: 5, next_cursor: 41, has_more: true } });
  });
  vi.stubGlobal('fetch', f);
  const page = mount(Logs);
  try {
    await flushPromises();
    expect(page.get('dialog').text()).toContain('debug-id');
    await page.get('dialog button').trigger('click');
    await page.get('[name="more"]').trigger('click');
    await flushPromises();
    const pages = f.mock.calls.map(([url]) => new URL(url)).filter((u) => u.pathname === '/api/admin/logs');
    expect(pages[1].searchParams.get('before')).toBe('41');
    expect(pages[0].searchParams.get('from_ts')).toBe(pages[1].searchParams.get('from_ts'));
  } finally {
    page.unmount();
    history.replaceState(null, '', '/');
  }
});

it('opens log maintenance when following the fragment within the logs page', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(url.endsWith('/facets') ? { actors: [], devices: [] } : { logs: [], page: { total: 0 } }),
    ),
  );
  const page = mount(Logs, { global: { stubs: { LogStorage: true } } });
  try {
    history.replaceState(null, '', '/logs#maintenance');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await flushPromises();
    expect(page.find('log-storage-stub').exists()).toBe(true);
  } finally {
    page.unmount();
    history.replaceState(null, '', '/');
  }
});

it('submits the reviewed storage snapshot only when the operator confirms', async () => {
  const f = vi.fn(async (url: string, options: RequestInit) =>
    Response.json(
      url.endsWith('storage')
        ? { snapshot: 'original', rotated_count: 2, rotated_bytes: 160, segments: [1, 2] }
        : { settings: { logRetentionDays: 30, runtimeRetentionDays: 30, accessRetentionDays: 7 } },
    ),
  );
  vi.stubGlobal('fetch', f);
  vi.stubGlobal('confirm', vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true));
  const page = mount(LogStorage, { global: { stubs: { Runtime: true } } });
  await flushPromises();
  await page.get('button.danger').trigger('click');
  expect(f.mock.calls.filter(([, o]) => o.method === 'POST')).toHaveLength(0);
  await page.get('button.danger').trigger('click');
  await flushPromises();
  const call = f.mock.calls.find(([url]) => url.endsWith('cleanup'))!;
  expect(JSON.parse(String(call[1].body))).toEqual({ scope: 'rotated', snapshot: 'original' });
  page.unmount();
});

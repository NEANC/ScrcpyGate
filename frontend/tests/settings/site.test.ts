import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Site from '../../src/settings/Site.vue';

it('saves site record retention while keeping the runtime site editor separate', async () => {
  const settings = {
    accessLogEnabled: true,
    accessRetentionDays: 7,
    expiryReminderDays: 3,
    logRetentionDays: 30,
    runtimeRetentionDays: 30,
  };
  const fetcher = vi.fn(async (url: string, options: RequestInit) =>
    url.includes('/video/runtime')
      ? Response.json({ area: 'site', revision: 's', values: {}, fields: [], diagnostics: [] })
      : Response.json({ settings, version: '1.1.0', timezone: 'UTC', serverTime: 1 }),
  );
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Site);
  await flushPromises();
  expect(page.find('[aria-label="网页分发"]').exists()).toBe(false);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/settings/rds'))).toBe(false);
  await page.get('select').setValue('15');
  await page.get('form').trigger('submit');
  await flushPromises();
  const [, options] = fetcher.mock.calls.find(
    ([url, options]) => url.endsWith('/api/admin/settings') && options.method === 'PUT',
  )!;
  expect(JSON.parse(String(options.body))).toMatchObject({ accessRetentionDays: 15, logRetentionDays: 30 });
  page.unmount();
});

it('requires confirmation to stop web delivery and can restore it without saving pending edits', async () => {
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    if (url.includes('/video/runtime')) return Response.json({ area: 'site', fields: [], values: {} });
    if (url.endsWith('/settings/web')) return Response.json(JSON.parse(String(options.body)));
    return Response.json({ settings: { accessLogEnabled: true, accessRetentionDays: 7 }, webEnabled: true });
  });
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Site);
  await flushPromises();
  const toggle = page.get('[aria-label="网页分发"]');
  const writes = () => fetcher.mock.calls.filter(([, options]) => options.method === 'PUT');
  await page.get('.retention select').setValue('15');
  await toggle.trigger('click');
  expect(page.get('dialog').text()).toContain('站点设置');
  await page.get('dialog').trigger('cancel');
  expect(writes()).toHaveLength(0);
  await toggle.trigger('click');
  await page.get('dialog footer .danger').trigger('click');
  await flushPromises();
  expect(toggle.attributes('aria-checked')).toBe('false');
  await toggle.trigger('click');
  await flushPromises();
  expect(toggle.attributes('aria-checked')).toBe('true');
  expect(writes().map(([url, options]) => [new URL(url).pathname, JSON.parse(String(options.body))])).toEqual([
    ['/api/admin/settings/web', { enabled: false }],
    ['/api/admin/settings/web', { enabled: true }],
  ]);
  expect(page.get<HTMLSelectElement>('.retention select').element.value).toBe('15');
  page.unmount();
});

it('keeps the current delivery state if the server rejects a change', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/video/runtime')) return Response.json({ area: 'site', fields: [], values: {} });
    if (url.endsWith('/settings/web')) return Response.json({ message: 'denied' }, { status: 403 });
    return Response.json({ settings: {}, webEnabled: false });
  });
  const page = mount(Site);
  await flushPromises();
  const toggle = page.get('[aria-label="网页分发"]');
  await toggle.trigger('click');
  await flushPromises();
  expect(toggle.attributes('aria-checked')).toBe('false');
  expect(page.get('[role=alert]').text()).toContain('denied');
  page.unmount();
});

it('isolates RDS enrollment, external mode, and confirmed credential deletion from site settings', async () => {
  const writes: unknown[] = [];
  const status = { enabled: false, external: false, externalAvailable: true, configured: false, state: 'disabled' };
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url.includes('/video/runtime')) return Response.json({ area: 'site', fields: [], values: {} });
    if (!url.endsWith('/settings/rds')) return Response.json({ settings: {}, rdsSupported: true });
    if (options.method === 'PUT') {
      const body = JSON.parse(String(options.body));
      writes.push(body);
      status.enabled = ['enable', 'external'].includes(body.action);
      status.external = body.action === 'external';
      if (body.action === 'enable') status.configured = true;
      if (body.action === 'clear') status.configured = false;
      status.state = status.enabled ? 'approval' : 'disabled';
    }
    return Response.json({ ...status, fingerprint: status.enabled ? 'AB1234' : '' });
  });
  const page = mount(Site);
  await flushPromises();
  const toggle = page.get('[aria-label="RDS"]');
  const input = 'input[autocomplete="new-password"]';
  expect(toggle.attributes('disabled')).toBeDefined();
  await page.get(input).setValue(' rds_test ');
  await toggle.trigger('click');
  await flushPromises();
  expect(writes).toEqual([{ action: 'enable', code: 'rds_test' }]);
  expect(page.text()).toContain('AB1234');
  expect(page.find(input).exists()).toBe(false);
  await toggle.trigger('click');
  await page.get('dialog').trigger('cancel');
  expect(writes).toHaveLength(1);
  await toggle.trigger('click');
  await page.get('dialog footer .danger').trigger('click');
  await flushPromises();
  expect(page.get<HTMLInputElement>(input).element.value).toBe('');
  await page.get('.rds .actions .danger').trigger('click');
  expect(writes).toHaveLength(2);
  await page.get('dialog footer .danger').trigger('click');
  await flushPromises();
  await page.get(input).setValue('discard');
  await page.get('[data-rdc="external"]').trigger('click');
  await toggle.trigger('click');
  await flushPromises();
  expect(writes.slice(1)).toEqual([{ action: 'disable' }, { action: 'clear' }, { action: 'external' }]);
  page.unmount();
});

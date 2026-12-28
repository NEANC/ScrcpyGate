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
  await page.get('select').setValue('15');
  await page.get('form').trigger('submit');
  await flushPromises();
  const [, options] = fetcher.mock.calls.find(
    ([url, options]) => url.endsWith('/api/admin/settings') && options.method === 'PUT',
  )!;
  expect(JSON.parse(String(options.body))).toMatchObject({ accessRetentionDays: 15, logRetentionDays: 30 });
  page.unmount();
});

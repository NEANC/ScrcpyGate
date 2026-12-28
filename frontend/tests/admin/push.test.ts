import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Push from '../../src/admin/Push.vue';

it('isolates channel drafts and includes only active provider fields in a save', async () => {
  const config = {
    provider: 'custom',
    configured: true,
    providers: [
      { name: 'custom', fields: ['url'] },
      { name: 'smtp', fields: ['host', 'port', 'password', 'ssl', 'starttls'] },
    ],
    params: {},
    params_set: {},
    events: [],
    samples: { test: { title: 'Test', message: 'body' } },
    method: 'POST',
    template_custom: true,
  };
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    if (url.endsWith('/push')) return Response.json(config);
    return Response.json({ configs: ['Blue'], items: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Push);
  await flushPromises();
  const provider = page.get('select[name="channel"]');
  await page.get('input[type="url"]').setValue('https://example.org/first');
  await provider.setValue('smtp');
  await page.get('input[name="host"]').setValue('mail.example.org');
  await page.get('input[name="port"]').setValue(465);
  await page.get('input[name="password"]').setValue('draft');
  await provider.setValue('custom');
  expect(page.get<HTMLInputElement>('input[type="url"]').element.value).toBe('https://example.org/first');
  await provider.setValue('smtp');
  expect(page.get('button[type="submit"][name="test"]').attributes('disabled')).toBeDefined();
  await page.get('form').trigger('submit');
  await flushPromises();
  const put = fetcher.mock.calls.find(([, options]) => options.method === 'PUT')!;
  expect(JSON.parse(String(put[1].body))).toMatchObject({
    provider: 'smtp',
    params: { host: 'mail.example.org', password: 'draft', port: 465, ssl: true },
    url: '',
    template: null,
  });
  page.unmount();
});

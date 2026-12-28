import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Runtime from '../../src/settings/Runtime.vue';

const payload = {
  area: 'logs',
  revision: 'rev-1',
  values: { LOG_LEVEL: 'INFO', LOG_FILE_ENABLED: false },
  fields: [
    {
      name: 'LOG_LEVEL',
      group: 'logs',
      area: 'logs',
      kind: 'str',
      zh: '日志等级',
      en: 'Log level',
      default: 'WARN',
      rule: ['DEBUG', 'INFO', 'WARN'],
      source: 'default',
    },
    {
      name: 'LOG_FILE_ENABLED',
      group: 'logs',
      area: 'logs',
      kind: 'bool',
      zh: '写入文件',
      en: 'Write files',
      default: true,
      source: 'default',
    },
  ],
};

it('loads a selected runtime area and saves an explicit partial replacement with its revision', async () => {
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    if (options.method === 'PUT')
      return Response.json({ ...payload, revision: 'rev-2', values: JSON.parse(String(options.body)).values });
    return Response.json(payload);
  });
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Runtime, { props: { area: 'logs' } });
  await flushPromises();
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('area=logs'), expect.anything());
  await page.get('select').setValue('DEBUG');
  await page.get('button[type=submit]').trigger('submit');
  await flushPromises();
  expect(fetcher).toHaveBeenLastCalledWith(
    expect.stringContaining('area=logs'),
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ revision: 'rev-1', values: { LOG_LEVEL: 'DEBUG', LOG_FILE_ENABLED: false } }),
    }),
  );
  page.unmount();
});

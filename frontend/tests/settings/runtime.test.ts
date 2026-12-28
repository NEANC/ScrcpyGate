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

it('shows the UDP endpoints and takes only the hostname from pasted web URLs', async () => {
  const model = {
    area: 'quality',
    revision: 'rtc',
    values: {},
    rtc_udp_port: 16500,
    fields: [
      { name: 'SG_RTC_LAN_IP', kind: 'str', rule: 15, default: '10.0.2.4' },
      { name: 'SG_RTC_PUBLIC_HOST', kind: 'str', rule: 253, default: 'gate.example.org' },
      { name: 'SG_RTC_PUBLIC_PORT', kind: 'int', rule: [1, 65535], default: 16501 },
    ].map((f) => ({ ...f, zh: f.name, en: f.name, source: 'compose', group: 'transport' })),
  };
  const fetcher = vi.fn(async () => Response.json(model));
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Runtime, { props: { area: 'quality' } });
  await flushPromises();
  expect(page.text()).toContain('10.0.2.4:16500');
  expect(page.text()).toContain('gate.example.org:16501');
  const inputs = page.findAll('form input');
  await inputs[0].trigger('paste', { clipboardData: { getData: () => 'http://192.168.1.12:5000/mirror' } });
  await inputs[1].trigger('paste', { clipboardData: { getData: () => 'https://media.example.org:8443/admin' } });
  expect(page.text()).toContain('192.168.1.12:16500');
  expect(page.text()).toContain('media.example.org:16501');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(fetcher).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
    body: JSON.stringify({ revision: 'rtc', values: { SG_RTC_LAN_IP: '192.168.1.12', SG_RTC_PUBLIC_HOST: 'media.example.org' } }),
  }));
  page.unmount();
});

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

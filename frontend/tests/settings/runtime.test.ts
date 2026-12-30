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

it('shows the automatic budget and its scope', async () => {
  const key = 'SG_AUTO_UPLINK_MBPS';
  const values: Record<string, Record<string, number>> = { global: { max_mbps: 9 }, dev: {} };
  const fetcher = vi.fn(async (url: string, opts: RequestInit) => {
    const scope = url.includes('device_id=dev') ? 'dev' : 'global';
    if (opts.method === 'PUT') values[scope] = JSON.parse(String(opts.body)).values;
    return Response.json({
      area: 'quality', revision: scope, devices: [{ id: 'dev', name: 'Device' }], values: values[scope],
      fields: [{ name: key, group: 'encoder', zh: '上行预算', kind: 'float', rule: [0.5, 1000],
        default: scope === 'dev' ? values.global[key] : 10 },
        { name: 'max_mbps', group: 'encoder', zh: '上限', kind: 'float', rule: [0.5, 1000], default: 10 }],
    });
  });
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Runtime, { props: { area: 'quality' } });
  await flushPromises();
  expect(page.text()).toContain('预留 20%');
  expect(page.text()).toContain('下次起流');
  for (const [scope, value] of [['global', 12.5], ['dev', 6.5]] as const) {
    if (scope === 'dev') await page.get('select').setValue('dev');
    await flushPromises();
    await page.get('input[type=number]').setValue(String(value));
    await page.get('form').trigger('submit');
    await flushPromises();
    expect(values[scope][key]).toBe(value);
  }
  await page.get('button[aria-label*="恢复默认"]').trigger('click');
  expect((page.get('input').element as HTMLInputElement).value).toBe('12.5');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(values.dev).toEqual({});
  expect(values.global.max_mbps).toBe(9);
  expect(fetcher.mock.calls.some(([url]) => url.includes('/restart'))).toBe(false);
  page.unmount();
});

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

it('selects a video source per mapped device and preserves inherited defaults', async () => {
  const model = {
    area: 'quality', revision: 'mode', values: {},
    fields: [
      { name: 'framebus_video', group: 'encoder', kind: 'bool', zh: '投屏来源', default: true },
      { name: 'webrtc', group: 'encoder', kind: 'bool', zh: 'WebRTC 视频', default: true },
    ],
  };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, opts: RequestInit) => {
    if (opts.method === 'PUT') model.values = JSON.parse(String(opts.body)).values;
    return Response.json(model);
  }));
  const page = mount(Runtime, { props: { area: 'quality', deviceId: 'dev' } });
  await flushPromises();
  const select = page.get('select#runtime-quality-framebus_video');
  expect(select.text()).toContain('FrameBus 直连');
  expect(page.get('#runtime-quality-webrtc').attributes('disabled')).toBeDefined();
  await select.setValue('false');
  expect(page.get('#runtime-quality-webrtc').attributes('disabled')).toBeUndefined();
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(model.values).toEqual({ framebus_video: false });
  await page.get('button[aria-label*="恢复默认"]').trigger('click');
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(model.values).toEqual({});
  expect((select.element as HTMLSelectElement).value).toBe('true');
  page.unmount();
});

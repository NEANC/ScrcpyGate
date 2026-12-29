import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Quality from '../../src/settings/Quality.vue';

it('loads the video catalog and saves supported defaults and transport modes', async () => {
  const data = {
    presets: [
      {
        id: 'balanced',
        name: '稳定',
        width: 1280,
        height: 720,
        max_fps: 30,
        bitrate_mbps: 3,
        builtin: true,
        enabled: true,
      },
      {
        id: 'sharp',
        name: '高清',
        width: 1920,
        height: 1080,
        max_fps: 30,
        bitrate_mbps: 6,
        builtin: true,
        enabled: true,
      },
    ],
    viewer_idle_minutes: 30,
    default_preset_id: 'balanced',
    fullscreen_profile: '',
    enabled_presets: ['balanced'],
    enabled_stream_modes: ['raw'],
    stream_modes: ['raw', 'protocol', 'legacy'],
    max_size_limit: 1280,
    bandwidth_preset: '',
    bandwidth_presets: [
      { key: 'auto', label: '自动' },
      { key: '5mbps', label: '标准 · 5 Mbps' },
    ],
  };
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    if (url.includes('/video/runtime'))
      return Response.json({ area: 'quality', revision: 'r', values: {}, fields: [], devices: [] });
    if (url.includes('/video/status'))
      return Response.json({
        status: {
          status: 'idle',
          mode: 'none',
          clientCount: 0,
          queueFrames: 0,
          queueBytes: 0,
          droppedFrames: 0,
          message: '暂无视频流',
          recovery: '等待视频流',
        },
        clients: [],
      });
    return Response.json(data);
  });
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Quality);
  await flushPromises();
  const rates = page.get('select[name=bandwidth]');
  expect(rates.findAll('option').map((o) => o.text())).toEqual(['自定义', '自动', '标准 · 5 Mbps']);
  expect((rates.element as HTMLSelectElement).value).toBe('');
  expect(page.text()).toContain('自动预算未启用');
  await rates.setValue('auto');
  expect(page.text()).toContain('保存后启用');
  await page.get('button[name=budget]').trigger('click');
  expect(page.get('nav button[aria-pressed=true]').text()).toBe('运行设置');
  await page.get('nav button').trigger('click');
  await rates.setValue('5mbps');
  await page.get('select[name=default]').setValue('sharp');
  await page.get('form').trigger('submit');
  await flushPromises();
  const [, options] = fetcher.mock.calls.find(
    ([url, options]) => url.endsWith('/api/admin/video') && options.method === 'PUT',
  )!;
  expect(JSON.parse(String(options.body))).toMatchObject({
    bandwidth_preset: '5mbps',
    default_preset_id: 'sharp',
    enabled_stream_modes: ['raw'],
  });
  await page.findAll('nav button').find(button => button.text() === '自动停止策略')!.trigger('click');
  await page.get('input[name=viewer_idle_minutes]').setValue('15');
  await page.get('form').trigger('submit');
  await flushPromises();
  const writes = fetcher.mock.calls.filter(([, opts]) => opts.method === 'PUT');
  expect(JSON.parse(String(writes[1][1].body))).toEqual({ viewer_idle_minutes: 15 });
  page.unmount();
});

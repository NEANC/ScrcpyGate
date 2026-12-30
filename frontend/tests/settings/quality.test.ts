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
    min_preset_max_size: 640, max_preset_max_size: 1920, fullscreen_min_max_size: 1280,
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

// Provide the same size limits as the video catalog and keep failed edits visible.
async function presetPage(pending = false) {
  const preset = { id: 'custom', name: '自定义', width: 640, height: 360, max_fps: 30, bitrate_mbps: 3, fullscreen_only: false };
  const catalog = {
    presets: [preset], stored_profiles: { custom: { width: 1600, height: 900 } },
    min_preset_max_size: 640, max_preset_max_size: 1920, fullscreen_min_max_size: 1280,
    enabled_presets: ['balanced'], enabled_stream_modes: ['raw'], bandwidth_presets: [],
  };
  const fetcher = vi.fn(async (url: string, options: RequestInit) => {
    if (pending && options.method === 'POST') return new Promise<Response>(() => {});
    if (options.method === 'POST') return Response.json({ message: '预设写入失败' }, { status: 503 });
    if (url.includes('/video/runtime')) return Response.json({ area: 'quality', revision: 'r', fields: [], values: {}, devices: [] });
    if (url.includes('/video/status')) return Response.json({ clients: [] });
    return Response.json(catalog);
  });
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Quality, { attachTo: document.body });
  await flushPromises();
  const button = (label: string) => page.findAll('button').find(b => b.text() === label)!;
  return { page, button, fetcher };
}

it('cancels creation without saving or leaving a modal open', async () => {
  const { page, button, fetcher } = await presetPage();
  try {
    await button('新增预设').trigger('click');
    await button('取消').trigger('click');
    expect(page.find('dialog').exists()).toBe(false);
    expect(fetcher.mock.calls.some(([, o]) => o.method === 'POST')).toBe(false);
  } finally { page.unmount(); }
});

it('validates the long edge before posting and keeps server errors in the editable dialog', async () => {
  const { page, button, fetcher } = await presetPage();
  try {
    await button('新增预设').trigger('click');
    const inputs = page.findAll<HTMLInputElement>('dialog input');
    await inputs[0].setValue('流畅');
    await inputs[1].setValue('639');
    await inputs[2].setValue('360');
    await button('保存预设').trigger('click');
    await flushPromises();
    expect(fetcher.mock.calls.some(([, o]) => o.method === 'POST')).toBe(false);
    expect(page.get('dialog [role=alert]').text()).toContain('640');
    for (const [width, height] of [[640, 360], [360, 640]]) {
      await inputs[1].setValue(width);
      await inputs[2].setValue(height);
      await button('保存预设').trigger('click');
      await flushPromises();
      expect(page.get('dialog [role=alert]').text()).toContain('预设写入失败');
    }
    expect(fetcher.mock.calls.filter(([, o]) => o.method === 'POST')).toHaveLength(2);
    expect(inputs[0].element.value).toBe('流畅');
  } finally { page.unmount(); }
});

it('requires the fullscreen minimum only for fullscreen-only presets', async () => {
  const { page, button, fetcher } = await presetPage();
  try {
    await button('新增预设').trigger('click');
    await page.get('dialog input').setValue('全屏');
    const width = page.get('dialog input[type=number]');
    await width.setValue(1279);
    await page.get('dialog input[type=checkbox]').setValue(true);
    await button('保存预设').trigger('click');
    expect(page.get('dialog [role=alert]').text()).toContain('1280');
    expect(fetcher.mock.calls.some(([, o]) => o.method === 'POST')).toBe(false);
    await width.setValue(1280);
    await button('保存预设').trigger('click');
    await flushPromises();
    expect(fetcher.mock.calls.filter(([, o]) => o.method === 'POST')).toHaveLength(1);
  } finally { page.unmount(); }
});

it('edits the stored size even when the global cap reduces the preview', async () => {
  const { page, button } = await presetPage();
  try {
    await button('编辑').trigger('click');
    expect(page.findAll<HTMLInputElement>('dialog input[type=number]').slice(0, 2).map(i => i.element.value)).toEqual(['1600', '900']);
  } finally { page.unmount(); }
});

it('shows that a preset is being saved and prevents repeated submissions', async () => {
  const { page, button, fetcher } = await presetPage(true);
  try {
    await button('新增预设').trigger('click');
    await page.get('dialog input').setValue('测试');
    await button('保存预设').trigger('click');
    expect(page.get('dialog .primary').text()).toContain('保存中');
    expect(page.get('dialog .primary').attributes('disabled')).toBeDefined();
    await page.get('dialog form').trigger('submit');
    expect(fetcher.mock.calls.filter(([, o]) => o.method === 'POST')).toHaveLength(1);
  } finally { page.unmount(); }
});

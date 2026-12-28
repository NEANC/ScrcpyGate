import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

const state = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; options?: Record<string, unknown> }>,
  alasStatus: {} as { status: string; can_run: boolean; can_edit: boolean },
  resolveStatus: undefined as
    ((config: string) => Promise<{ status: string; can_run: boolean; can_edit: boolean }>) | undefined,
  deniedConfig: '',
}));
vi.mock('../../src/api', () => ({
  ApiError: class extends Error {},
  request: vi.fn(async (path: string, options?: Record<string, unknown>) => {
    state.calls.push({ path, options });
    if (path === '/api/video/preferences')
      return {
        preset_catalog: [
          {
            id: 'balanced',
            name: 'Balanced',
            max_size: 1280,
            max_fps: 30,
            video_bit_rate: 3000000,
            projection_allowed: true,
          },
        ],
        enabled_presets: ['balanced'],
        selected_preset_id: 'balanced',
        stream_mode: 'raw',
        enabled_stream_modes: ['raw', 'legacy'],
      };
    if (path === '/api/alas/configs')
      return {
        configs: [{ config_name: 'Farm', can_run: true, can_edit: true, is_default: true }],
        default_config: 'Farm',
      };
    if (path === '/api/alas/status') {
      const config = String((options?.query as Record<string, string>)?.config ?? '');
      if (config === state.deniedConfig) throw new Error('configuration not authorized');
      return state.resolveStatus ? state.resolveStatus(config) : state.alasStatus;
    }
    if (path === '/api/alas/toggle') return { ok: true };
    return {};
  }),
}));
vi.mock('../../src/resources/AlasEditor.vue', () => ({ default: { template: '<div>Editor ready</div>' } }));
import QualityPanel from '../../src/mirror/QualityPanel.vue';
import AlasPanel from '../../src/mirror/AlasPanel.vue';

describe('mirror panels', () => {
  beforeEach(() => {
    state.calls = [];
    state.alasStatus = { status: 'stopped', can_run: true, can_edit: true };
    state.resolveStatus = undefined;
    state.deniedConfig = '';
    vi.stubGlobal('confirm', () => true);
  });

  it('applies quality to the active device viewer by client id', async () => {
    const wrapper = mount(QualityPanel, { props: { deviceId: 'device-a', clientId: 'viewer-7' } });
    await flushPromises();
    await wrapper.find('select').setValue('legacy');
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('保存并应用'))!
      .trigger('click');
    await flushPromises();
    expect(state.calls.at(-1)).toEqual({
      path: '/api/devices/device-a/mirror/settings',
      options: {
        method: 'PUT',
        body: { profile: 'balanced', scrcpy_stream_mode: 'legacy', client_id: 'viewer-7' },
      },
    });
    wrapper.unmount();
  });

  it('saves account defaults only when no device is being watched', async () => {
    const wrapper = mount(QualityPanel);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('保存并应用'))!
      .trigger('click');
    await flushPromises();
    expect(state.calls.at(-1)).toEqual({
      path: '/api/video/preferences',
      options: { method: 'PUT', body: { profile: 'balanced', stream_mode: 'raw' } },
    });
    wrapper.unmount();
  });

  it('loads one authorized ALAS instance and posts the server contract', async () => {
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a', config: 'Farm' } });
    await flushPromises();
    expect(state.calls.filter((call) => call.path === '/api/alas/configs')).toHaveLength(0);
    expect(state.calls.filter((call) => call.path === '/api/alas/status')).toHaveLength(1);
    expect(state.calls.find((call) => call.path === '/api/alas/status')?.options).toEqual({
      query: { device_id: 'device-a', config: 'Farm' },
    });
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('启动'))!
      .trigger('click');
    await flushPromises();
    expect(state.calls.find((call) => call.path === '/api/alas/toggle')).toEqual({
      path: '/api/alas/toggle',
      options: { method: 'POST', body: { config_name: 'Farm', device_id: 'device-a', action: 'start' } },
    });
    wrapper.unmount();
  });

  it('does not allow starting an ALAS instance with unknown status', async () => {
    state.alasStatus = { status: 'unknown', can_run: true, can_edit: true };
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a', config: 'Farm' } });
    await flushPromises();
    expect(
      wrapper
        .findAll('button')
        .find((b) => b.text().includes('启动'))
        ?.attributes('disabled'),
    ).toBeDefined();
    wrapper.unmount();
  });

  it('uses the current status permission over the binding snapshot', async () => {
    state.alasStatus = { status: 'stopped', can_run: false, can_edit: false };
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a' } });
    await flushPromises();
    expect(state.calls.filter((call) => call.path === '/api/alas/status')).toHaveLength(1);
    expect(
      wrapper
        .findAll('button')
        .find((button) => button.text().includes('启动'))
        ?.attributes('disabled'),
    ).toBeDefined();
    expect(wrapper.findAll('button').some((button) => button.text().includes('编辑配置'))).toBe(false);
    wrapper.unmount();
  });

  it('shows the inline editor without requesting ALAS data', async () => {
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a', config: 'Farm', inline: true } });
    await flushPromises();
    expect(wrapper.text()).toContain('Editor ready');
    expect(state.calls).toHaveLength(0);
    wrapper.unmount();
  });

  it('does not request ALAS data when disabled', async () => {
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a', enabled: false } });
    await flushPromises();
    expect(state.calls).toHaveLength(0);
    wrapper.unmount();
  });

  it('does not show status or actions for an unauthorized config', async () => {
    state.deniedConfig = 'Farm';
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a', config: 'Farm' } });
    await flushPromises();
    expect(wrapper.text()).toContain('configuration not authorized');
    expect(wrapper.text()).not.toContain('已停止');
    expect(wrapper.findAll('button').some((button) => button.text().includes('启动'))).toBe(false);
    wrapper.unmount();
  });

  it('ignores status responses for an earlier selected config', async () => {
    let resolveFarm!: (value: { status: string; can_run: boolean; can_edit: boolean }) => void;
    state.resolveStatus = (config) =>
      config === 'Farm'
        ? new Promise((resolve) => {
            resolveFarm = resolve;
          })
        : Promise.resolve({ status: 'idle', can_run: true, can_edit: true });
    const wrapper = mount(AlasPanel, { props: { deviceId: 'device-a', config: 'Farm' } });
    await flushPromises();
    await wrapper.setProps({ config: 'Quarry' });
    await flushPromises();
    resolveFarm({ status: 'running', can_run: true, can_edit: true });
    await flushPromises();
    expect(wrapper.text()).toContain('空闲');
    expect(wrapper.text()).not.toContain('运行中');
    wrapper.unmount();
  });
});

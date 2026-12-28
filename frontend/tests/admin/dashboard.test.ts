import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Dashboard from '../../src/admin/Dashboard.vue';

it('resolves public links, de-duplicates bound configs and probes ALAS only on explicit refresh', async () => {
  const snapshot = {
    devices: [
      {
        id: 'device_real',
        public_id: 'dev_public',
        name: 'Lab',
        enabled: true,
        adb_ok: false,
        adb_state: 'network_unreachable',
        session: null,
      },
    ],
    users: [],
    attention: [],
    active_sessions: [],
    recent_activities: [],
    logging_health: { listener_alive: true },
    alas: {
      enabled: true,
      bindings: Array(2).fill({ device_id: 'dev_public', config_name: 'Blue' }),
      config_statuses: [{ config: 'Blue', status: 'running' }],
    },
  };
  const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith('/toggle') ? { ok: true } : snapshot));
  vi.stubGlobal('fetch', fetcher);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const page = mount(Dashboard);
  try {
    await flushPromises();
    expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('runtime=1'), expect.anything());
    expect(page.text()).toContain('网络不可达');
    expect(page.get('a[href*="device="]').attributes('href')).toBe('/mirror?device=dev_public');
    await vi.advanceTimersByTimeAsync(30000);
    await flushPromises();
    expect(fetcher).toHaveBeenLastCalledWith(expect.stringContaining('runtime=0'), expect.anything());
    await page.get('button[aria-label*="Lab"]').trigger('click');
    expect(page.text().split('Blue')).toHaveLength(2);
    await page.get('dialog button.danger').trigger('click');
    await flushPromises();
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining('/api/admin/alas/toggle'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ config_name: 'Blue', device_id: 'device_real', action: 'stop' }),
      }),
    );
  } finally {
    page.unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
});

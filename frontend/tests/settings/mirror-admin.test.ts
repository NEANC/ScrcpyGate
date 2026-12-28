import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import MirrorAdmin from '../../src/settings/MirrorAdmin.vue';

it('hides a dock action and saves feature visibility and layout together', async () => {
  const data = {
    roles: [{ id: 'admin', label: '管理员' }],
    groups: [
      {
        id: 'topbar',
        label: '顶部状态条',
        items: [{ id: 'status', label: '设备状态条', group: 'topbar', default_enabled: true }],
      },
      {
        id: 'dock',
        label: '底部控制栏',
        items: [
          { id: 'watch', label: '观看', group: 'dock' },
          { id: '@alas', label: 'ALAS', group: 'dock', anchor: true },
        ],
      },
    ],
    features: { admin: { status: true, watch: true } },
    layout: { admin: { level1: ['watch', '@alas'], level2: [] } },
    default_layout: { admin: { level1: ['watch', '@alas'], level2: [] } },
    alas_anchor: '@alas',
  };
  const fetcher = vi.fn(async (_url: string, options: RequestInit) => Response.json(data));
  vi.stubGlobal('fetch', fetcher);
  const page = mount(MirrorAdmin);
  await flushPromises();
  await page.get('select[aria-label*="菜单位置"]').setValue('pool');
  await page.get('button.primary').trigger('click');
  await flushPromises();
  const [, options] = fetcher.mock.calls.find(([, options]) => options.method === 'PUT')!;
  expect(JSON.parse(String(options.body))).toMatchObject({ layout: { admin: { level1: ['@alas'], level2: [] } } });
  page.unmount();
});

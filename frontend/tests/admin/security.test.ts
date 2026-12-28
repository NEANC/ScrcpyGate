import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import Access from '../../src/admin/Access.vue';
import Bans from '../../src/admin/Bans.vue';
import LoginSessions from '../../src/admin/LoginSessions.vue';
import Guard from '../../src/admin/Guard.vue';

it('keeps the same access window and cursor when appending a page', async () => {
  const fetcher = vi.fn(async (url: string) =>
    Response.json({ items: [], enabled: false, retention_days: 7, page: { has_more: true, next_before_id: 7 } }),
  );
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Access);
  await flushPromises();
  await page.get('[name="more"]').trigger('click');
  const [first, next] = fetcher.mock.calls.map(([url]) => new URL(url).searchParams);
  expect(next.get('before_id')).toBe('7');
  expect(next.get('to_ts')).toEqual(first.get('to_ts'));
  page.unmount();
});

it('does not confirm blocking the current IP without a second explicit decision', async () => {
  const fetcher = vi.fn(async (url: string, options: RequestInit) =>
    options.method === 'POST'
      ? Response.json({ code: 'self_ban_confirmation_required' }, { status: 409 })
      : Response.json({ items: [], page: { offset: 0, limit: 50 }, counters: { active: 0 } }),
  );
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal(
    'confirm',
    vi.fn(() => false),
  );
  const page = mount(Bans, { props: { ip: '192.0.2.45' } });
  await flushPromises();
  await page.get('form').trigger('submit');
  await flushPromises();
  const calls = fetcher.mock.calls.filter(([, o]) => o.method === 'POST');
  expect(calls).toHaveLength(1);
  expect(String(calls[0][1].body)).not.toContain('confirmSelfBan');
  expect(confirm).toHaveBeenCalledOnce();
  page.unmount();
});

it('never revokes the current login and keeps accounts separate on a shared device', async () => {
  const sessions = ['admin', 'admin', 'other'].map((username, id) => ({
    username,
    device_id: 'shared',
    id: String(id),
    current: id === 0,
  }));
  const f = vi.fn(async (url: string, options: RequestInit) => Response.json({ sessions }));
  vi.stubGlobal('fetch', f);
  vi.stubGlobal('confirm', () => true);
  const page = mount(LoginSessions);
  await flushPromises();
  expect(page.findAll('button.danger')).toHaveLength(2);
  await page.get('button.danger').trigger('click');
  await flushPromises();
  const removed = f.mock.calls.filter(([, o]) => o.method === 'DELETE');
  expect(removed.map(([url]) => new URL(url).pathname)).toEqual(['/api/admin/login-sessions/1']);
  page.unmount();
});

it('only submits changed login policy fields and rejects incompatible difficulty limits', async () => {
  const config = {
    enabled: true,
    captcha_enabled: true,
    captcha_bits_base: 14,
    captcha_bits_max: 18,
    lockout_threshold: 3,
  };
  const f = vi.fn(async (url: string, o: RequestInit) =>
    Response.json({ config, defaults: config, active: [], locked: [], overridden: [] }),
  );
  vi.stubGlobal('fetch', f);
  const page = mount(Guard);
  await flushPromises();
  await page.get('[name="captcha_bits_base"]').setValue(20);
  await page.get('form').trigger('submit');
  expect(f).toHaveBeenCalledTimes(1);
  await page.get('[name="captcha_bits_base"]').setValue(15);
  await page.get('form').trigger('submit');
  await flushPromises();
  expect(JSON.parse(String(f.mock.calls[1][1].body))).toEqual({ captcha_bits_base: 15 });
  page.unmount();
});

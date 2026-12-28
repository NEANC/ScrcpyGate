import { expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import Login from '../../src/auth/Login.vue';
import Account from '../../src/components/Account.vue';
import Notifications from '../../src/components/Notifications.vue';
import { session, site } from '../../src/app';

it('offers admin enrollment, validates confirmation locally and respects the remember setting', async () => {
  site.remember = false;
  const f = vi.fn().mockResolvedValue(Response.json({ setup_required: true, min_password_length: 12 }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  expect(w.get<HTMLInputElement>('#username').element.value).toBe('admin');
  expect(w.find('#login-remember').exists()).toBe(false);
  await w.get('#password').setValue('a-long-test-password');
  await w.get('#confirm-password').setValue('different');
  await w.get('form').trigger('submit');
  expect(f).toHaveBeenCalledTimes(1);
  expect(w.get('[role=alert]').text()).toContain('不一致');
  w.unmount();
});

it('requires both the session cookie and matching csrf before navigating after login', async () => {
  const f = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ setup_required: false }))
    .mockResolvedValueOnce(Response.json({ user: { username: 'test' }, csrf_token: 'new' }))
    .mockResolvedValueOnce(Response.json({ user: { username: 'test' }, csrf_token: 'old' }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  await w.get('#username').setValue('test');
  await w.get('#password').setValue('sample');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(f).toHaveBeenCalledTimes(3);
  expect(w.get('[role=alert]').text()).toContain('会话');
  w.unmount();
});

it('holds account controls behind mandatory password change', async () => {
  session.must_change_password = true;
  const w = mount(Account);
  await w.get('dialog').trigger('cancel');
  expect(w.emitted('close')).toBeUndefined();
  expect(w.findAll('input[type=password]')).toHaveLength(3);
  w.unmount();
  session.must_change_password = false;
});

it('uses the server unread total rather than the current page size', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ unread: 26, items: [] })));
  const w = mount(Notifications);
  await flushPromises();
  expect(w.text()).toContain('26');
  w.unmount();
});

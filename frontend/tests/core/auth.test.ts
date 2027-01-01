import { expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import Login from '../../src/auth/Login.vue';
import Account from '../../src/components/Account.vue';
import Notifications from '../../src/components/Notifications.vue';
import { session, site } from '../../src/app';

it('keeps a same-origin client on local sign-in when OIDC redirects are configured', async () => {
  vi.stubGlobal('RedawnClient', { api: 1, alasNative: true });
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ oidc: 'auto' }));
  vi.stubGlobal('fetch', fetcher);
  const page = mount(Login);
  await flushPromises();
  expect(fetcher).toHaveBeenCalledOnce();
  expect(page.find('#login-oidc').exists()).toBe(false);
  expect(page.find('#login-submit').exists()).toBe(true);
  page.unmount();
});

it('offers admin enrollment, validates confirmation locally and respects the remember setting', async () => {
  site.remember = false;
  const f = vi.fn().mockResolvedValue(Response.json({ setup_required: true, min_password_length: 12 }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  expect(w.get<HTMLInputElement>('#username').element.value).toBe('admin');
  expect(w.find('#login-remember').exists()).toBe(false);
  expect(w.find('#login-oidc').exists()).toBe(false);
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

it('keeps password login usable when optional OIDC discovery fails', async () => {
  const f = vi.fn()
    .mockResolvedValueOnce(Response.json({ oidc: 'auto' }))
    .mockResolvedValueOnce(Response.json({}, { status: 503 }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  expect(f).toHaveBeenCalledTimes(2);
  expect(f.mock.calls[1][0]).toContain('/api/auth/oidc/start');
  expect(w.get('#login-oidc').text()).toContain('单点登录');
  expect(w.get('[role=alert]').text()).toContain('密码');
  expect(w.get('#login-submit').attributes('disabled')).toBeUndefined();
  w.unmount();
});

it('offers manual OIDC after logout without starting another redirect', async () => {
  history.replaceState(null, '', '/login?local=1');
  const f = vi.fn().mockResolvedValueOnce(Response.json({ oidc: 'auto' }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  expect(f).toHaveBeenCalledTimes(1);
  expect(w.find('#login-oidc').exists()).toBe(true);
  w.unmount();
  history.replaceState(null, '', '/login');
});

it('consumes redirects once and removes the code before falling back to password login', async () => {
  history.replaceState(null, '', '/auth/oidc/callback?code=once&state=random');
  const f = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 'OIDC_ACCOUNT_UNAVAILABLE' }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ oidc: 'auto' }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  expect(f).toHaveBeenCalledTimes(2);
  expect(f.mock.calls[0][0]).toContain('/api/auth/oidc/finish');
  expect(location.href).not.toContain('once');
  expect(w.get('[role=alert]').text()).toContain('绑定');
  w.unmount();
  history.replaceState(null, '', '/login');
});

it('returns to the signed-in account when the owner cancels linking', async () => {
  history.replaceState(null, '', '/auth/oidc/callback?error=access_denied&state=once');
  const f = vi.fn().mockResolvedValueOnce(Response.json({ code: 'OIDC_LINK_FAILED' }, { status: 400 }));
  vi.stubGlobal('fetch', f);
  const w = mount(Login);
  await flushPromises();
  expect(w.find('#login-form').exists()).toBe(false);
  expect(w.get('a').attributes('href')).toBe('/mirror?account=1');
  expect(f).toHaveBeenCalledTimes(1);
  w.unmount();
  history.replaceState(null, '', '/login');
});

it('confirms unlink with just the current password', async () => {
  session.is_active = true;
  session.oidc_enabled = session.oidc_linked = true;
  const f = vi.fn().mockResolvedValueOnce(Response.json({ signed_out: false }));
  vi.stubGlobal('fetch', f);
  const w = mount(Account);
  await w.get('#account-oidc').trigger('click');
  expect(w.findAll('input[type=password]')).toHaveLength(1);
  await w.get('input').setValue('existing-password');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(f.mock.calls[0][1].method).toBe('DELETE');
  expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ current_password: 'existing-password' });
  expect(session.oidc_linked).toBe(false);
  session.oidc_enabled = false;
  session.is_active = false;
  w.unmount();
});

it('uses the server unread total rather than the current page size', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ unread: 26, items: [] })));
  const w = mount(Notifications);
  await flushPromises();
  expect(w.text()).toContain('26');
  w.unmount();
});

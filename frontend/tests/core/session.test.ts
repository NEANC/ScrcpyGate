import { expect, it, vi } from 'vitest';
import { effectScope, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { syncPreferences, refreshSession, session, t, locale } from '../../src/app';
import Dialog from '../../src/components/Dialog.vue';
import App from '../../src/App.vue';

it('boots the native toolbar and CSRF from /me only and clears privileges on revocation', async () => {
  const client = { api: 1, alasNative: true, admin: false };
  const replace = vi.fn();
  vi.stubGlobal('RedawnClient', client);
  vi.stubGlobal('location', { origin: location.origin, pathname: '/mirror', search: '', replace });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('WebSocket', class { close() {} });
  document.head.innerHTML = '<meta name="csrf-token" content="">';
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({
    user: { username: 'test', is_active: true, is_admin: true, oidc_enabled: false }, csrf_token: 'fresh',
  })).mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetcher);
  const page = mount(App, { global: { stubs: { AsyncComponentWrapper: true } } });
  try {
    expect(client.admin).toBe(false);
    await flushPromises();
    expect(fetcher.mock.calls[0][0]).toBe(location.origin + '/api/me');
    expect(document.head.querySelector('meta')?.content).toBe('fresh');
    expect(client.admin).toBe(true);
    session.is_admin = false;
    await nextTick();
    expect(client.admin).toBe(false);
    session.is_admin = true;
    await nextTick();
    document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
    expect(replace).toHaveBeenCalledWith('/login');
    expect(client.admin).toBe(false);
  } finally {
    page.unmount();
    document.head.innerHTML = '';
  }
});

it('discards the previous role even when an old session request finishes late', async () => {
  let done!: (res: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    done = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(Response.json({ user: { username: 'me', role: 'user', is_admin: false } })),
  );
  const earlier = refreshSession();
  await refreshSession();
  done(Response.json({ user: { username: 'me', role: 'admin', is_admin: true } }));
  await earlier;
  expect(session.is_admin).toBe(false);
  expect(session.role).toBe('user');
});

it('switches interface copy while leaving user data to Vue text interpolation', () => {
  locale.value = 'en-US';
  expect(t('测试', 'Test')).toBe('Test');
  locale.value = 'zh-CN';
  expect(t('测试', 'Test')).toBe('测试');
});

it('does not auto-login a second tab after its shared session is revoked', async () => {
  const replace = vi.fn();
  vi.stubGlobal('location', { origin: location.origin, pathname: '/mirror', replace });
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  session.oidc_enabled = true;
  const w = mount(App);
  try {
    document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
    expect(replace).toHaveBeenCalledWith('/login?local=1');
  } finally {
    w.unmount();
    vi.unstubAllGlobals();
    session.oidc_enabled = false;
  }
});

it('uses negotiated locale until the user explicitly chooses one', async () => {
  const scope = effectScope();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  localStorage.clear();
  locale.value = 'zh-CN';
  scope.run(syncPreferences);
  expect(localStorage.getItem('scrcpygate:locale')).toBeNull();
  locale.value = 'en-US';
  await nextTick();
  expect(localStorage.getItem('scrcpygate:locale')).toBe('en-US');
  expect(document.cookie).toContain('scrcpygate_locale=en-US');
  scope.stop();
});

it('blocks Escape during mandatory password change but allows closing a normal sheet', async () => {
  const w = mount(Dialog, { props: { title: 'Password', locked: true } });
  await w.get('dialog').trigger('cancel');
  expect(w.emitted('close')).toBeUndefined();
  await w.setProps({ locked: false });
  await w.get('dialog').trigger('cancel');
  expect(w.emitted('close')).toHaveLength(1);
  w.unmount();
});

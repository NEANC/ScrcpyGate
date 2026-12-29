import { mount, flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Users from '../../src/resources/Users.vue';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../src/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api')>()),
  request,
}));

describe('Users', () => {
  beforeEach(() => { request.mockReset(); });

  it('loads users from the server and saves account role changes', async () => {
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/users' && options?.method === 'PUT') return Promise.resolve({ users: [] });
      if (path === '/api/admin/users')
        return Promise.resolve({
          users: [{ username: 'operator', role: 'user', enabled: true, expires_at: null, alas_visible: true }],
        });
      if (path === '/api/admin/permissions') return Promise.resolve({ users: [], devices: [], permissions: [] });
      return Promise.resolve({ assignments: [] });
    });
    const wrapper = mount(Users);
    await flushPromises();
    expect(wrapper.text()).toContain('operator');
    await wrapper.get('button[data-action="edit"]').trigger('click');
    await wrapper.get('select[name="role"]').setValue('admin');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(request.mock.calls.find((call) => call[0] === '/api/admin/users' && call[1]?.method === 'PUT')).toEqual([
      '/api/admin/users',
      expect.objectContaining({
        method: 'PUT',
        body: expect.objectContaining({ username: 'operator', role: 'admin' }),
      }),
    ]);
  });

  it('shows accounts and device permissions when the optional ALAS service is unavailable', async () => {
    request.mockImplementation((path: string) => {
      if (path === '/api/admin/users')
        return Promise.resolve({
          users: [{ username: 'operator', role: 'user', enabled: true, expires_at: null, alas_visible: true }],
        });
      if (path === '/api/admin/permissions')
        return Promise.resolve({
          users: [],
          devices: [{ device_id: 'phone', name: 'Phone', enabled: true }],
          permissions: [],
        });
      if (path === '/api/admin/alas/permissions') return Promise.resolve({ assignments: [] });
      return Promise.resolve({
        configs: [],
        remote_configs: [],
        bound_configs: [],
        error: 'ALAS is not configured',
      });
    });
    const wrapper = mount(Users);
    await flushPromises();
    expect(wrapper.text()).toContain('operator');
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('权限'))!
      .trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Phone');
    expect(wrapper.get('dialog').text()).toContain('ALAS 配置');
  });

  it('does not preselect device-only mappings and reuses their device on an explicit grant', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === '/api/admin/alas/permissions') return {
        assignments: [{ username: '', device_only: true, config_name: 'farm', device_id: 'phone' }],
      };
      if (path === '/api/admin/alas/config-matches') return {
        matches: [{ state: 'matched', device_id: 'other', config_name: 'farm' }],
      };
      return {
        users: [{ username: 'operator', role: 'user', enabled: true }], permissions: [],
        devices: [{ device_id: 'phone', name: 'Phone' }, { device_id: 'other', name: 'Other' }],
      };
    });
    const wrapper = mount(Users);
    await flushPromises();
    await wrapper.findAll('button').find(button => button.text().includes('权限'))!.trigger('click');
    await flushPromises();
    const row = wrapper.findAll('dialog .grant-row').find(item => item.text().includes('farm'))!;
    expect((row.get('input').element as HTMLInputElement).checked).toBe(false);
    await row.get('input').setValue(true);
    expect((row.get('select').element as HTMLSelectElement).value).toBe('phone');
    expect(row.get('select').attributes('disabled')).toBeDefined();
    expect((row.findAll('input')[1].element as HTMLInputElement).checked).toBe(false);
    wrapper.unmount();
  });

  it('discards permission edits when canceled and keeps the original snapshot on reopen', async () => {
    const rows = {
      username: 'operator',
      device_id: 'phone',
      public_device_id: 'phone',
      assigned: false,
      can_view: false,
      can_control: false,
      device_enabled: true,
      effective: false,
    };
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/users')
        return Promise.resolve({
          users: [{ username: 'operator', role: 'user', enabled: true, expires_at: null, alas_visible: true }],
        });
      if (path === '/api/admin/permissions')
        return Promise.resolve({
          users: [],
          devices: [{ device_id: 'phone', name: 'Phone', enabled: true }],
          permissions: [{ ...rows }],
        });
      if (path === '/api/admin/alas/permissions')
        return Promise.resolve({
          assignments: [
            {
              username: 'operator',
              config_name: 'farm',
              device_id: 'phone',
              can_run: true,
              can_edit: true,
              is_default: true,
            },
          ],
        });
      if (path === '/api/admin/alas/configs') return Promise.resolve({ configs: ['farm', 'unbound'] });
      return Promise.resolve({});
    });
    const wrapper = mount(Users);
    await flushPromises();
    const open = () =>
      wrapper
        .findAll('button')
        .find((button) => button.text().includes('权限'))!
        .trigger('click');
    await open();
    await flushPromises();
    const dialog = wrapper.get('dialog');
    await dialog.find('input[type="checkbox"]').setValue(true);
    const unbound = dialog.findAll('.grant-row').find((row) => row.text().includes('unbound'))!;
    await unbound.get('input[type="checkbox"]').setValue(true);
    await dialog
      .findAll('button')
      .find((button) => button.text().includes('取消'))!
      .trigger('click');
    await open();
    await flushPromises();
    const reopened = wrapper.get('dialog');
    expect((reopened.find('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(false);
    const reopenedUnbound = reopened.findAll('.grant-row').find((row) => row.text().includes('unbound'))!;
    expect((reopenedUnbound.get('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(false);
    expect(
      request.mock.calls.some(
        ([path, options]) => path === '/api/admin/users/operator/permissions' && options?.method === 'PUT',
      ),
    ).toBe(false);
  });

  it('edits expiry as local datetime and sends Unix seconds', async () => {
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/users' && options?.method === 'PUT') return Promise.resolve({ users: [] });
      if (path === '/api/admin/users')
        return Promise.resolve({
          users: [
            {
              username: 'operator',
              role: 'user',
              enabled: true,
              expires_at: 1700000000,
              alas_visible: true,
            },
          ],
        });
      if (path === '/api/admin/permissions') return Promise.resolve({ users: [], devices: [], permissions: [] });
      return Promise.resolve({ assignments: [] });
    });
    const wrapper = mount(Users);
    await flushPromises();
    await wrapper.get('button[data-action="edit"]').trigger('click');
    const expiry = wrapper.get('input[type="datetime-local"]');
    const initial = new Date(1700000000 * 1000 - new Date(1700000000 * 1000).getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16);
    expect((expiry.element as HTMLInputElement).value).toBe(initial);
    await expiry.setValue('2030-05-06T07:08');
    await wrapper.get('#user-form').trigger('submit');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/users',
      expect.objectContaining({
        body: expect.objectContaining({
          expires_at: Math.floor(new Date('2030-05-06T07:08').valueOf() / 1000),
        }),
      }),
    );
  });

  it('normalizes integer account flags from the Go API before editing and saving', async () => {
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/users' && options?.method === 'PUT') return Promise.resolve({ users: [] });
      if (path === '/api/admin/users')
        return Promise.resolve({
          users: [
            {
              username: 'operator',
              role: 'user',
              enabled: true,
              expires_at: null,
              alas_visible: true,
              must_change_password: 1,
              password_reminder_pending: 0,
            },
          ],
        });
      if (path === '/api/admin/permissions') return Promise.resolve({ users: [], devices: [], permissions: [] });
      return Promise.resolve({ assignments: [] });
    });
    const wrapper = mount(Users);
    await flushPromises();
    await wrapper.get('button[data-action="edit"]').trigger('click');
    const mustChange = wrapper.findAll('input[type="checkbox"]')[1];
    expect((mustChange.element as HTMLInputElement).checked).toBe(true);
    await wrapper.get('#user-form').trigger('submit');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/users',
      expect.objectContaining({ body: expect.objectContaining({ must_change_password: true }) }),
    );
  });

  it('keeps a typed duplicate username in account creation mode', async () => {
    request.mockImplementation((path: string) =>
      path === '/api/admin/users'
        ? Promise.resolve({
            users: [{ username: 'operator', role: 'user', enabled: true, expires_at: null, alas_visible: true }],
          })
        : path === '/api/admin/permissions'
          ? Promise.resolve({ users: [], devices: [], permissions: [] })
          : Promise.resolve({ assignments: [] }),
    );
    const wrapper = mount(Users);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('添加用户'))!
      .trigger('click');
    await wrapper.get('input[autocomplete="username"]').setValue('operator');
    expect(wrapper.get('dialog').text()).toContain('添加账户');
    expect((wrapper.get('input[autocomplete="username"]').element as HTMLInputElement).disabled).toBe(false);
    expect((wrapper.get('input[autocomplete="new-password"]').element as HTMLInputElement).required).toBe(true);
    await wrapper.get('input[autocomplete="new-password"]').setValue('a-long-password');
    await wrapper.get('#user-form').trigger('submit');
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('该用户名已存在');
    expect(request.mock.calls.some(([path, options]) => path === '/api/admin/users' && options?.method === 'PUT')).toBe(
      false,
    );
  });

  it('confirms deletion with the administrator password expected by the server', async () => {
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/users/operator' && options?.method === 'DELETE') return new Promise(() => {});
      if (path === '/api/admin/users')
        return Promise.resolve({
          users: [{ username: 'operator', role: 'user', enabled: true, expires_at: null, alas_visible: true }],
        });
      if (path === '/api/admin/permissions') return Promise.resolve({ users: [], devices: [], permissions: [] });
      return Promise.resolve({ assignments: [] });
    });
    const wrapper = mount(Users);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('删除'))!
      .trigger('click');
    await flushPromises();
    await wrapper.get('dialog input[type="password"]').setValue('admin-pass');
    await wrapper
      .findAll('dialog button')
      .find((button) => button.text().includes('确认删除'))!
      .trigger('click');
    await flushPromises();
    expect(wrapper.get('dialog .danger').attributes('disabled')).toBeDefined();
    expect(wrapper.get('dialog .danger').text()).toContain('删除中');
    wrapper.unmount();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/users/operator',
      expect.objectContaining({ method: 'DELETE', body: { current_password: 'admin-pass' } }),
    );
  });
});

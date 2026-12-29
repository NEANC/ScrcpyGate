import { mount, flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Devices from '../../src/resources/Devices.vue';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../src/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api')>()),
  request,
}));

describe('Devices', () => {
  beforeEach(() => request.mockReset());

  it('shows the live device state and refreshes the selected device status', async () => {
    request.mockResolvedValueOnce({
      devices: [
        {
          id: 'phone-1',
          public_id: 'dev-public',
          name: 'Phone',
          address: '10.0.0.1:5555',
          enabled: true,
          state: 'device',
          video_encoders: { h264: ['avc.demo'], av1: ['av1.demo'] },
          session: null,
        },
      ],
    });
    request.mockResolvedValueOnce({ state: 'offline', adb_state: 'offline' });
    request.mockResolvedValueOnce({
      devices: [
        {
          id: 'phone-1',
          name: 'Phone',
          address: '10.0.0.1:5555',
          enabled: true,
          state: 'offline',
          session: null,
        },
      ],
    });
    const wrapper = mount(Devices);
    await flushPromises();
    expect(wrapper.text()).toContain('Phone');
    expect(wrapper.text()).toContain('av1.demo');
    expect(wrapper.text()).toContain('未列出');
    expect(wrapper.text()).toContain('未验证');
    expect(wrapper.get('a.open-link').attributes('href')).toBe('/mirror?device=dev-public');
    await wrapper.get('button[data-action="probe"]').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/devices/phone-1/adb/test',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(wrapper.text()).toContain('离线');
    expect(wrapper.text()).toContain('未知');
  });

  it('creates a first device grant from the access dialog', async () => {
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/devices')
        return Promise.resolve({
          devices: [
            {
              id: 'phone-1',
              public_id: 'dev-public',
              name: 'Phone',
              address: '10.0.0.1:5555',
              enabled: true,
              state: 'device',
            },
          ],
        });
      if (path === '/api/admin/permissions')
        return Promise.resolve({
          users: [{ username: 'operator', role: 'user' }],
          devices: [],
          permissions: [],
        });
      if (path === '/api/admin/alas/permissions')
        return Promise.resolve({
          assignments: [
            {
              username: 'operator',
              config_name: 'farm',
              device_id: 'dev-public',
              can_run: true,
              can_edit: false,
              is_default: true,
            },
          ],
        });
      return Promise.resolve({});
    });
    const wrapper = mount(Devices);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('访问授权'))!
      .trigger('click');
    await flushPromises();
    const dialog = wrapper.get('dialog');
    expect(dialog.text()).toContain('Phone');
    expect(dialog.text()).toContain('operator · farm');
    await dialog.get('input[type="checkbox"]').setValue(true);
    await dialog
      .findAll('button')
      .find((button) => button.text().includes('保存'))!
      .trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/permissions',
      expect.objectContaining({
        method: 'PUT',
        body: { username: 'operator', device_id: 'phone-1', can_view: true, can_control: false },
      }),
    );
  });

  it('links and unlinks a config by public device ID with no ordinary users', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const link = { username: '', device_only: true, config_name: 'farm', device_id: 'phone' };
    let linked = false;
    request.mockImplementation(async (path: string, options?: { method?: string; body: { enabled: boolean } }) => {
      if (path === '/api/admin/devices') return { devices: [{ id: 'internal', public_id: 'phone', name: 'Phone', enabled: true }] };
      if (path === '/api/admin/permissions') return { users: [{ username: 'admin', role: 'admin' }], permissions: [] };
      if (path === '/api/admin/alas/configs') return { remote_configs: ['farm'] };
      if (options?.method === 'PUT') linked = options.body.enabled;
      return { assignments: linked ? [link] : [] };
    });
    const wrapper = mount(Devices);
    await flushPromises();
    await wrapper.findAll('button').find(button => button.text() === '关联 ALAS')!.trigger('click');
    await flushPromises();
    expect(wrapper.find('dialog input').exists()).toBe(false);
    await wrapper.get('dialog .grant-row select').setValue('farm');
    await wrapper.get('dialog .grant-row button').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith('/api/admin/alas/permissions', expect.objectContaining({
      method: 'PUT', body: { device_only: true, config_name: 'farm', device_id: 'phone', enabled: true, confirm_move: false },
    }));
    expect(wrapper.get('dialog').text()).toContain('设备关联 · farm');
    const remove = wrapper.get('dialog .danger');
    await remove.trigger('click');
    await flushPromises();
    expect(linked).toBe(true);
    await remove.trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith('/api/admin/alas/permissions', expect.objectContaining({
      method: 'PUT', body: { device_only: true, config_name: 'farm', device_id: 'phone', enabled: false },
    }));
    expect(request).not.toHaveBeenCalledWith('/api/admin/permissions', expect.anything());
    expect(wrapper.get('dialog').text()).not.toContain('设备关联 · farm');
    confirm.mockRestore();
    wrapper.unmount();
  });

  it('keeps a device link independent when granting a user access and blocks another device’s config', async () => {
    request.mockImplementation(async (path: string) => {
      if (path === '/api/admin/devices') return { devices: [{ id: 'internal', public_id: 'phone', name: 'Phone', enabled: true }] };
      if (path === '/api/admin/permissions') return { users: [{ username: 'operator', role: 'user' }], permissions: [] };
      if (path === '/api/admin/alas/configs') return { remote_configs: ['farm', 'other'] };
      return { assignments: [
        { username: '', device_only: true, config_name: 'farm', device_id: 'phone' },
        { username: '', device_only: true, config_name: 'other', device_id: 'tablet' },
      ] };
    });
    const wrapper = mount(Devices);
    await flushPromises();
    await wrapper.findAll('button').find(button => button.text() === '关联 ALAS')!.trigger('click');
    await flushPromises();
    expect(wrapper.find('dialog input').exists()).toBe(false);
    await wrapper.get('dialog .access-user select').setValue('operator');
    const row = wrapper.get('dialog .grant-row:has(select)');
    await row.get('select').setValue('other');
    expect(row.get('button').attributes('disabled')).toBeDefined();
    await row.get('select').setValue('farm');
    await row.findAll('input')[2].setValue(true);
    await row.get('button').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith('/api/admin/alas/permissions', expect.objectContaining({
      method: 'PUT', body: { username: 'operator', device_id: 'phone', config_name: 'farm',
        can_run: true, can_edit: true, grant_view: true, confirm_move: false },
    }));
    expect(wrapper.get('dialog').text()).toContain('设备关联 · farm');
    wrapper.unmount();
  });

  it('deletes a device only after the in-app confirmation dialog is accepted', async () => {
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/devices' && options?.method === 'DELETE') return Promise.resolve({});
      if (path === '/api/admin/devices')
        return Promise.resolve({
          devices: [{ id: 'phone-1', name: 'Phone', address: '10.0.0.1:5555', enabled: true, state: 'device' }],
        });
      return Promise.resolve({});
    });
    const wrapper = mount(Devices);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((button) => button.text().trim() === '删除')!
      .trigger('click');
    await flushPromises();
    expect(wrapper.get('dialog').text()).toContain('确定删除设备');
    await wrapper
      .findAll('dialog button')
      .find((button) => button.text().includes('确认删除'))!
      .trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith('/api/admin/devices/phone-1', expect.objectContaining({ method: 'DELETE' }));
  });
});

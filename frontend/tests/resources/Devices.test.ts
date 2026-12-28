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
    expect(wrapper.get('a.open-link').attributes('href')).toBe('/mirror?device=dev-public');
    await wrapper.get('button[data-action="probe"]').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/devices/phone-1/adb/test',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(wrapper.text()).toContain('离线');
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

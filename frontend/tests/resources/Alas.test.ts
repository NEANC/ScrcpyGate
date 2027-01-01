import { mount, flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api';
import Alas from '../../src/resources/Alas.vue';
import AlasEditor from '../../src/resources/AlasEditor.vue';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../src/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api')>()),
  request,
}));

const overview = {
  settings: { enabled: true, base_url: 'http://alas:22267', workbench_alas_visible: true, password_set: true },
  status: {
    connection_state: 'connected',
    config_statuses: [{ config: 'farm', status: 'stopped', guard_enabled: false }],
  },
  users: [{ username: 'operator', role: 'user', is_active: true }],
  devices: [{ device_id: 'phone', name: 'Phone' }],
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
  bound_configs: ['farm'],
};

describe('Alas', () => {
  beforeEach(() => {
    request.mockReset();
  });

  it.each([1, 2])('keeps the JSON editor but hides proxied HTML only on compatible native API %i', async (api) => {
    vi.stubGlobal('RedawnClient', { api, alasNative: true });
    request.mockResolvedValue(overview);
    const page = mount(Alas);
    await flushPromises();
    expect(page.find('[href="/api/admin/alas/webui/"]').exists()).toBe(api !== 1);
    expect(page.get('.binding-card').text()).toContain('farm');
    page.unmount();
  });

  it('shows implicit admin access without creating editable grants or duplicating bound configs', async () => {
    request.mockResolvedValue({
      ...overview,
      users: [{ username: 'admin', role: 'admin' }, ...overview.users],
      status: { ...overview.status, remote_configs: ['farm', 'daily'] },
      assignments: [...overview.assignments, { ...overview.assignments[0], username: 'admin' }],
    });
    const wrapper = mount(Alas);
    await flushPromises();
    expect(wrapper.get('.status-strip').text()).toContain('已连接');
    expect(wrapper.get('.status-strip').text()).toContain('0 个归属冲突');
    const rows = wrapper.findAll('.binding-card');
    expect(rows.map((row) => row.get('strong').text())).toEqual(['farm', 'daily']);
    expect(rows[0].text()).toContain('已停止');
    expect(rows[1].text()).toContain('未知');
    expect(wrapper.get('.detail').text()).toContain('1 个自动授权');
    expect(wrapper.find('.detail button').exists()).toBe(false);
    await wrapper.get('.master input').setValue('OPER');
    expect(wrapper.get('.detail h2').text()).toBe('operator');
    expect(wrapper.get('.detail').text()).toContain('编辑关联');
    expect(request).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it('counts conflicting configs rather than grants and filters users by distinct nonempty devices', async () => {
    request.mockResolvedValue({
      ...overview,
      users: [{ username: 'admin', role: 'admin' }, ...overview.users, { username: 'guest', role: 'user' }],
      assignments: [
        ...overview.assignments,
        { ...overview.assignments[0], username: 'guest', device_id: 'tablet' },
        { ...overview.assignments[0], config_name: 'shared' },
        { ...overview.assignments[0], config_name: 'shared', username: 'guest', device_id: '' },
      ],
      bound_configs: ['farm', 'shared'],
    });
    const wrapper = mount(Alas);
    await flushPromises();
    const conflicts = wrapper.get('.status-strip button');
    expect(conflicts.text()).toContain('1 个归属冲突');
    await conflicts.trigger('click');
    expect(wrapper.findAll('.list strong').map((el) => el.text())).toEqual(['operator', 'guest']);
    expect(wrapper.get('.detail h2').text()).toBe('operator');
    expect(wrapper.findAll('.binding-card .error')).toHaveLength(1);
    await wrapper.get('.master select').setValue('unlinked');
    expect(wrapper.get('.detail h2').text()).toBe('admin');
    expect(request).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it('opens connection settings during discovery without overwriting edits when it finishes', async () => {
    let discovery!: (data: unknown) => void;
    let local!: (data: unknown) => void;
    request.mockReturnValueOnce(new Promise(resolve => { discovery = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { local = resolve; }));
    const wrapper = mount(Alas);
    await wrapper.findAll('button').find(b => b.text().includes('连接设置'))!.trigger('click');
    expect(wrapper.find('dialog [role=status]').exists()).toBe(true);
    expect(wrapper.find('dialog input').exists()).toBe(false);
    local({ settings: overview.settings });
    await flushPromises();
    const url = wrapper.get('dialog input[type=url]');
    expect((url.element as HTMLInputElement).value).toBe('http://alas:22267');
    expect(wrapper.get('dialog').text()).toContain('清除已保存的密码');
    await url.setValue('http://other:22267');
    discovery(overview);
    await flushPromises();
    expect((url.element as HTMLInputElement).value).toBe('http://other:22267');
    wrapper.unmount();
  });

  it('saves relay settings without submitting unsaved passwords and confirms replacement per instance', async () => {
    const relay = { enabled: false, origin: 'http://scrcpygate:5000', items: {} };
    const active = {
      ...relay,
      enabled: true,
      items: { farm: { name: 'farm', state: 'manual', revision: 'previous' } },
    };
    request.mockResolvedValueOnce(overview)
      .mockResolvedValueOnce({ settings: { ...overview.settings, relay } })
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce(active);
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper.findAll('button').find(b => b.text().includes('连接设置'))!.trigger('click');
    await flushPromises();
    await wrapper.get('dialog input[type=password]').setValue('unsaved');
    await wrapper.get('dialog fieldset input[type=checkbox]').setValue(true);
    await wrapper.get('dialog fieldset button').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith('/api/admin/alas/relay', {
      method: 'PUT', body: { enabled: true, origin: relay.origin },
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const replace = wrapper.get('dialog fieldset div button');
    await replace.trigger('click');
    expect(request).toHaveBeenCalledTimes(3);
    await replace.trigger('click');
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith('/api/admin/alas/relay', {
      method: 'PUT', body: { enabled: true, origin: relay.origin, replace: 'farm', revision: 'previous' },
    });
    confirm.mockRestore();
    wrapper.unmount();
  });

  it('allows retry inside the dialog after a local settings read fails', async () => {
    request.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('retry'))
      .mockResolvedValueOnce({ settings: overview.settings });
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper.findAll('button').find(b => b.text().includes('连接设置'))!.trigger('click');
    await flushPromises();
    expect(wrapper.get('dialog [role=alert]').text()).toContain('retry');
    expect(wrapper.find('dialog input').exists()).toBe(false);
    await wrapper.findAll('dialog button').find(b => b.text().includes('重试'))!.trigger('click');
    await flushPromises();
    expect(wrapper.find('dialog input[type=url]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('keeps the full native WebUI proxy link and sends the selected config action', async () => {
    request.mockImplementation((path: string, options?: { query?: Record<string, string> }) =>
      path === '/api/admin/alas' && options?.query?.refresh === '1'
        ? Promise.resolve(overview)
        : Promise.resolve({ status: { status: 'stopped', guard_enabled: false } }),
    );
    const wrapper = mount(Alas);
    await flushPromises();
    expect(wrapper.get('a[href="/api/admin/alas/webui/"]').attributes('target')).toBe('_blank');
    await wrapper.findAll('.tabs button')[1].trigger('click');
    await flushPromises();
    await wrapper.get('button[data-action="start"]').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/alas/toggle',
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({ config_name: 'farm', action: 'start' }),
      }),
    );
  });

  it('keeps existing hidden choices and never submits a failed menu lookup', async () => {
    request.mockImplementation((path: string) =>
      path.endsWith('/menu') ? Promise.reject(new Error('offline')) : overview,
    );
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('隐藏菜单'))!
      .trigger('click');
    await flushPromises();
    const save = wrapper.get('dialog button.primary');
    expect(save.attributes('disabled')).toBeDefined();
    await save.trigger('click');
    expect(request).not.toHaveBeenCalledWith('/api/admin/alas', expect.objectContaining({ method: 'PUT' }));
    wrapper.unmount();
  });

  it('preserves hidden entries absent from a particular configuration', async () => {
    const data = {
      ...overview,
      settings: { ...overview.settings, hidden_tasks: ['Other'], hidden_webui_menus: ['Update'] },
    };
    request.mockImplementation((path: string) =>
      path.endsWith('/menu')
        ? { items: [{ id: 'Update', label: 'Update' }], user_tasks: [{ id: 'Daily', label: 'Daily' }] }
        : data,
    );
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('隐藏菜单'))!
      .trigger('click');
    await flushPromises();
    const inputs = wrapper.findAll('dialog input[type=checkbox]');
    await inputs[0].setValue(true);
    await inputs[1].setValue(false);
    await wrapper.get('dialog button.primary').trigger('click');
    expect(request).toHaveBeenCalledWith('/api/admin/alas', {
      method: 'PUT',
      body: { hidden_tasks: ['Other', 'Daily'], hidden_webui_menus: [] },
    });
    await flushPromises();
    expect(request.mock.calls.filter(([path]) => path === '/api/admin/alas')).toHaveLength(2);
    wrapper.unmount();
  });

  it('refreshes an unknown status before starting and stops when it remains unavailable', async () => {
    const fresh = { ...overview, status: { ...overview.status, config_statuses: [] } };
    request.mockImplementation((path: string, options?: { query?: Record<string, string> }) => {
      if (path === '/api/admin/alas' && !options?.query?.config) return Promise.resolve(fresh);
      if (path === '/api/admin/alas' && options?.query?.config === 'farm')
        return Promise.resolve({ status: { config: 'farm', status: 'unknown' } });
      return Promise.resolve({});
    });
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper.findAll('.tabs button')[1].trigger('click');
    await flushPromises();
    await wrapper.get('button[data-action="start"]').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith(
      '/api/admin/alas',
      expect.objectContaining({ query: { config: 'farm', refresh: '1' } }),
    );
    expect(request).not.toHaveBeenCalledWith('/api/admin/alas/toggle', expect.anything());
  });

  it('does not apply a delayed preflight or its action to the next config', async () => {
    const data = {
      ...overview,
      bound_configs: ['farm', 'other'],
      status: {
        ...overview.status,
        config_statuses: [
          { config: 'farm', status: 'unknown' },
          { config: 'other', status: 'stopped', task: 'other-task' },
        ],
      },
    };
    let finish!: (data: unknown) => void;
    request.mockImplementation((path: string, options?: { query?: { config?: string } }) => {
      if (options?.query?.config === 'farm')
        return new Promise((resolve) => {
          finish = resolve;
        });
      if (options?.query?.config === 'other')
        return { status: { config: 'other', status: 'stopped', task: 'other-task' } };
      if (path === '/api/admin/alas') return data;
      return { ok: true };
    });
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper.findAll('.tabs button')[1].trigger('click');
    await wrapper.get('button[data-action=start]').trigger('click');
    await wrapper
      .findAll('.list button')
      .find((b) => b.text().includes('other'))!
      .trigger('click');
    await flushPromises();
    finish({ status: { config: 'farm', status: 'stopped', task: 'old-task' } });
    await flushPromises();
    expect(wrapper.text()).toContain('other-task');
    expect(request).not.toHaveBeenCalledWith('/api/admin/alas/toggle', expect.anything());
    wrapper.unmount();
  });

  it('links a config without granting access, then assigns a user on the linked device only', async () => {
    const link = { username: '', device_only: true, config_name: 'farm', device_id: 'phone' };
    const assignments: unknown[] = [];
    request.mockImplementation(async (path: string, options?: { body?: typeof link }) => {
      if (path === '/api/admin/alas/permissions') {
        assignments.push(options?.body?.device_only ? link : options?.body);
        return { ok: true };
      }
      return {
        ...overview, assignments: [...assignments],
        users: [{ ...overview.users[0], device_ids: null }],
        devices: [...overview.devices, { device_id: 'other', name: 'Other' }],
      };
    });
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper.findAll('.tabs button')[1].trigger('click');
    const open = wrapper.findAll('.config-actions button').find(button => button.text().includes('绑定设备'))!;
    await open.trigger('click');
    expect(wrapper.find('dialog input[type=checkbox]').exists()).toBe(false);
    expect(wrapper.get('dialog button.primary').attributes('disabled')).toBeDefined();
    await wrapper.findAll('dialog select')[1].setValue('phone');
    await wrapper.get('dialog button.primary').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith('/api/admin/alas/permissions', expect.objectContaining({
      method: 'PUT', body: { device_only: true, config_name: 'farm', device_id: 'phone', enabled: true, confirm_move: false },
    }));
    expect(wrapper.get('.detail-head').text()).toContain('未关联用户 · Phone');
    await open.trigger('click');
    const [user, device] = wrapper.findAll('dialog select');
    expect((device.element as HTMLSelectElement).value).toBe('phone');
    await user.setValue('operator');
    expect(wrapper.get('dialog button.primary').attributes('disabled')).toBeDefined();
    await device.setValue('other');
    expect(wrapper.get('dialog .error').text()).toContain('同一台设备');
    await device.setValue('phone');
    await wrapper.findAll('dialog input[type=checkbox]')[3].setValue(true);
    await wrapper.get('dialog button.primary').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenCalledWith('/api/admin/alas/permissions', expect.objectContaining({
      method: 'PUT', body: { username: 'operator', config_name: 'farm', device_id: 'phone',
        can_run: true, can_edit: true, grant_view: true, is_default: false, confirm_move: false },
    }));
    expect(wrapper.get('.detail-head').text()).toContain('operator · Phone');
    expect(wrapper.get('.config-actions').text()).toContain('解除设备关联');
    expect(wrapper.get('.status-strip').text()).toContain('0 个归属冲突');
    wrapper.unmount();
  });

  it('keeps device-only assignments out of the user list and cancels an unconfirmed move', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    request.mockImplementation(async (path: string) => {
      if (path === '/api/admin/alas/permissions')
        throw new ApiError(409, 'HTTP_ERROR', { detail: { code: 'alas_binding_move_confirm' } });
      return {
        ...overview, users: [],
        assignments: [{ username: '', device_only: true, config_name: 'farm', device_id: 'phone' }],
        devices: [...overview.devices, { device_id: 'other', name: 'Other' }],
      };
    });
    const wrapper = mount(Alas);
    await flushPromises();
    expect(wrapper.find('.binding-card').exists()).toBe(false);
    await wrapper.findAll('.tabs button')[1].trigger('click');
    await wrapper.findAll('.config-actions button').find(button => button.text().includes('绑定设备'))!.trigger('click');
    await wrapper.findAll('dialog select')[1].setValue('other');
    await wrapper.get('dialog button.primary').trigger('click');
    await flushPromises();
    expect(confirm).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([path]) => path === '/api/admin/alas/permissions')).toHaveLength(1);
    expect(wrapper.find('dialog').exists()).toBe(true);
    confirm.mockRestore();
    wrapper.unmount();
  });

  it('retries a binding move only after the conflict dialog is confirmed', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    request.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === '/api/admin/alas' && !options?.method) return Promise.resolve({
        ...overview, users: [{ ...overview.users[0], device_ids: ['phone', 'other'] }],
        devices: [...overview.devices, { device_id: 'other', name: 'Other' }],
      });
      if (path === '/api/admin/alas/permissions') {
        const body = (options as unknown as { body: Record<string, unknown> }).body;
        if (!body.confirm_move)
          throw new ApiError(409, 'HTTP_ERROR', { detail: { code: 'alas_binding_move_confirm' } });
      }
      return Promise.resolve({});
    });
    const wrapper = mount(Alas);
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((button) => button.text().includes('编辑关联'))!
      .trigger('click');
    await flushPromises();
    const bindingDialog = wrapper.findAll('dialog').find((dialog) => dialog.text().includes('配置关联'))!;
    await bindingDialog.findAll('select')[1].setValue('other');
    await bindingDialog.get('button.primary').trigger('click');
    await flushPromises();
    const writes = request.mock.calls.filter(([path]) => path === '/api/admin/alas/permissions');
    expect(writes).toHaveLength(2);
    expect(writes[0][1]).toEqual(expect.objectContaining({ body: expect.objectContaining({ confirm_move: false }) }));
    expect(writes[1][1]).toEqual(expect.objectContaining({ body: expect.objectContaining({ confirm_move: true }) }));
    expect(confirm).toHaveBeenCalledOnce();
    confirm.mockRestore();
  });

  it('clears native fields when the selected instance loses authorization', async () => {
    request.mockResolvedValueOnce({
      config: 'farm',
      task: 'General',
      tasks: [],
      fields: [{ name: 'name', title: 'Name', type: 'text', value: 'secret' }],
      status: 'stopped',
      revision: 'rev',
      can_edit: true,
    });
    request.mockRejectedValueOnce(new ApiError(403, 'HTTP_ERROR'));
    const wrapper = mount(AlasEditor, { props: { config: 'farm' } });
    await flushPromises();
    expect(wrapper.get('input').element).toBeTruthy();
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.find('input').exists()).toBe(false);
    expect(wrapper.get('[role="alert"]').text()).toContain('没有访问权限');
  });
});

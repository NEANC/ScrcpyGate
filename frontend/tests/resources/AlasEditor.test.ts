import { mount, flushPromises } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AlasEditor from '../../src/resources/AlasEditor.vue';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('../../src/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/api')>()),
  request,
}));

const page = (config: string, revision: string, value: string) => ({
  config,
  task: 'General',
  tasks: [{ id: 'General', label: '常规' }],
  fields: [{ name: 'General_name', title: '名称', type: 'text', value }],
  status: 'stopped',
  revision,
  can_edit: true,
});

describe('AlasEditor', () => {
  beforeEach(() => request.mockReset());

  it('leaves the current field untouched when a refresh is cancelled', async () => {
    request.mockResolvedValue(page('alpha', 'rev-1', 'Before'));
    const wrapper = mount(AlasEditor, { props: { config: 'alpha' } });
    await flushPromises();
    await wrapper.get('input').setValue('Draft');
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    await wrapper.get('.editor-toolbar button').trigger('click');
    expect(request).toHaveBeenCalledTimes(1);
    expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('Draft');
    wrapper.unmount();
  });

  it('discards an earlier instance response after the selected config changes', async () => {
    let resolveOld!: (value: unknown) => void;
    request.mockImplementation((...args: unknown[]) => {
      const options = args[1] as { query: { config: string } } | undefined;
      return options?.query.config === 'alpha'
        ? new Promise((resolve) => {
            resolveOld = resolve;
          })
        : Promise.resolve(page('beta', 'rev-beta', 'Beta'));
    });
    const wrapper = mount(AlasEditor, { props: { config: 'alpha', deviceId: 'device-a' } });
    await wrapper.setProps({ config: 'beta' });
    await flushPromises();
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('Beta');
    resolveOld(page('alpha', 'rev-alpha', 'Alpha'));
    await flushPromises();
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('Beta');
    expect((wrapper.get('input').element as HTMLInputElement).value).not.toBe('Alpha');
  });

  it('sends only the changed field together with the current revision', async () => {
    request.mockResolvedValueOnce(page('alpha', 'rev-1', 'Before'));
    request.mockResolvedValueOnce(page('alpha', 'rev-2', 'After'));
    const wrapper = mount(AlasEditor, { props: { config: 'alpha' } });
    await flushPromises();
    await wrapper.get('input').setValue('After');
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('After');
    await wrapper.get('button.save-field').trigger('click');
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith(
      '/api/alas/config-fields',
      expect.objectContaining({
        method: 'PUT',
        query: { config: 'alpha', task: 'General' },
        body: { revision: 'rev-1', changes: { General_name: 'After' } },
      }),
    );
  });
});

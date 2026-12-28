import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Devices from '../../src/resources/Devices.vue'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('../../src/api', async importOriginal => ({ ...(await importOriginal<typeof import('../../src/api')>()), request }))

describe('Devices', () => {
  beforeEach(() => request.mockReset())

  it('shows the live device state and refreshes the selected device status', async () => {
    request.mockResolvedValueOnce({devices:[{id:'phone-1',name:'Phone',address:'10.0.0.1:5555',enabled:true,state:'device',session:null}]})
    request.mockResolvedValueOnce({state:'offline',adb_state:'offline'})
    request.mockResolvedValueOnce({devices:[{id:'phone-1',name:'Phone',address:'10.0.0.1:5555',enabled:true,state:'offline',session:null}]})
    const wrapper = mount(Devices)
    await flushPromises()
    expect(wrapper.text()).toContain('Phone')
    await wrapper.get('button[data-action="probe"]').trigger('click')
    await flushPromises()
    expect(request).toHaveBeenCalledWith('/api/admin/devices/phone-1/adb/test',expect.objectContaining({method:'POST'}))
    expect(wrapper.text()).toContain('offline')
  })
})

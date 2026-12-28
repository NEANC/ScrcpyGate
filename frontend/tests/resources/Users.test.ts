import { mount, flushPromises } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Users from '../../src/resources/Users.vue'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('../../src/api', async importOriginal => ({ ...(await importOriginal<typeof import('../../src/api')>()), request }))

describe('Users', () => {
  beforeEach(() => request.mockReset())

  it('loads users from the server and saves account role changes', async () => {
    request.mockImplementation((path:string,options?:{method?:string}) => {
      if (path === '/api/admin/users' && options?.method === 'PUT') return Promise.resolve({users:[]})
      if (path === '/api/admin/users') return Promise.resolve({users:[{username:'operator',role:'user',enabled:true,expires_at:null,alas_visible:true}]})
      if (path === '/api/admin/permissions') return Promise.resolve({users:[],devices:[],permissions:[]})
      return Promise.resolve({assignments:[]})
    })
    const wrapper = mount(Users)
    await flushPromises()
    expect(wrapper.text()).toContain('operator')
    await wrapper.get('button[data-action="edit"]').trigger('click')
    await wrapper.get('select[name="role"]').setValue('admin')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(request.mock.calls.find(call => call[0] === '/api/admin/users' && call[1]?.method === 'PUT')).toEqual([
      '/api/admin/users',expect.objectContaining({method:'PUT',body:expect.objectContaining({username:'operator',role:'admin'})}),
    ])
  })
})

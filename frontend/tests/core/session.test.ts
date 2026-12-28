import { expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { refreshSession, session, t, locale } from '../../src/app'
import Dialog from '../../src/components/Dialog.vue'

it('discards the previous role even when an old session request finishes late', async () => {
  let done!: (res: Response) => void
  const delayed = new Promise<Response>(resolve => {done = resolve})
  vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(delayed)
    .mockResolvedValueOnce(Response.json({ user: {username:'me',role:'user',is_admin:false} })))
  const earlier = refreshSession()
  await refreshSession()
  done(Response.json({user:{username:'me',role:'admin',is_admin:true}}))
  await earlier
  expect(session.is_admin).toBe(false)
  expect(session.role).toBe('user')
})

it('switches interface copy while leaving user data to Vue text interpolation', () => {
  locale.value = 'en-US'
  expect(t('测试','Test')).toBe('Test')
  locale.value = 'zh-CN'
  expect(t('测试','Test')).toBe('测试')
})

it('blocks Escape during mandatory password change but allows closing a normal sheet', async () => {
  const w = mount(Dialog, {props:{title:'Password',locked:true}})
  await w.get('dialog').trigger('cancel')
  expect(w.emitted('close')).toBeUndefined()
  await w.setProps({locked:false})
  await w.get('dialog').trigger('cancel')
  expect(w.emitted('close')).toHaveLength(1)
  w.unmount()
})

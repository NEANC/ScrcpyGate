import { describe, expect, it } from 'vitest'
import { canControlDevice, normalizeDevice, selectVisibleDevices } from '../../src/mirror/model'

describe('mirror device model', () => {
  it('normalizes device presence and keeps view and control permissions separate', () => {
    expect(normalizeDevice({ id: 'a', status: 'ready', can_view: true, can_control: false })).toMatchObject({
      id: 'a', name: 'a', online: true, permission: true, canControl: false,
    })
    expect(normalizeDevice({ id: 'b', status: 'offline', can_view: true })).toMatchObject({ online: false })
    expect(normalizeDevice({ id: 'c', status: 'disabled' })).toMatchObject({ online: false })
  })

  it('limits selected devices to visible IDs while retaining order', () => {
    expect(selectVisibleDevices(['b', 'missing', 'a'], ['a', 'b', 'c'])).toEqual(['b', 'a'])
  })

  it('requires both view and control permission before acquiring a lease', () => {
    expect(canControlDevice(normalizeDevice({ id: 'a', online: true }))).toBe(true)
    expect(canControlDevice(normalizeDevice({ id: 'b', can_view: false }))).toBe(false)
    expect(canControlDevice(normalizeDevice({ id: 'c', can_control: false }))).toBe(false)
  })
})

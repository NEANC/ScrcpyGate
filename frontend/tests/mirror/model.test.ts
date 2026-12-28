import { describe, expect, it } from 'vitest';
import { gridColumns, canControlDevice, normalizeDevice, selectVisibleDevices } from '../../src/mirror/model';

describe('mirror device model', () => {
  it('normalizes device presence and keeps view and control permissions separate', () => {
    expect(normalizeDevice({ id: 'a', status: 'ready', can_view: true, can_control: false })).toMatchObject({
      id: 'a',
      name: 'a',
      online: true,
      permission: true,
      canControl: false,
    });
    expect(normalizeDevice({ id: 'b', status: 'offline', can_view: true })).toMatchObject({ online: false });
    expect(normalizeDevice({ id: 'c', status: 'disabled' })).toMatchObject({ online: false });
  });

  it('reads actual grant, online and owner fields from a gateway device row', () => {
    const d = normalizeDevice({
      id: 'dev_a',
      adb_ok: true,
      state: 'device',
      can_view: true,
      can_control: true,
      session: { viewer_count: 2, control_lock: { username: 'User' } },
    });
    expect(d).toMatchObject({ id: 'dev_a', online: true, viewers: 2, controller: 'User' });
    expect(normalizeDevice({ id: 'b', adb_ok: false, state: 'unauthorized' }).online).toBe(false);
  });

  it('fits portrait and landscape tiles without discarding a narrow display', () => {
    expect(gridColumns(302, 450, Array(6).fill(9 / 16), 0)).toBe(1);
    expect(gridColumns(374, 720, Array(6).fill(9 / 16), 0)).toBe(2);
    expect(gridColumns(1000, 780, Array(4).fill(16 / 9), 0)).toBe(2);
    expect(gridColumns(1100, 640, Array(4).fill(16 / 9), 450)).toBe(2);
  });

  it('limits selected devices to visible IDs while retaining order', () => {
    expect(selectVisibleDevices(['b', 'missing', 'a'], ['a', 'b', 'c'])).toEqual(['b', 'a']);
  });

  it('requires both view and control permission before acquiring a lease', () => {
    expect(canControlDevice(normalizeDevice({ id: 'a', online: true }))).toBe(true);
    expect(canControlDevice(normalizeDevice({ id: 'b', can_view: false }))).toBe(false);
    expect(canControlDevice(normalizeDevice({ id: 'c', can_control: false }))).toBe(false);
  });
});

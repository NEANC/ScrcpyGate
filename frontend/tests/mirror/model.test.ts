import { describe, expect, it } from 'vitest';
import { canControlDevice, displayAngle, linkedRowHeight, pictureBox, normalizeDevice, previewStatuses, selectVisibleDevices } from '../../src/mirror/model';

describe('mirror device model', () => {
  it('prioritizes failures, preserves per-instance detail and skips unbound configs', () => {
    const statuses = previewStatuses([
      { device_id: 'a', config_name: 'Daily', status: 'running' },
      { device_id: 'a', config_name: 'Event', status: 'error' },
      { device_id: 'b', config_name: 'Test', status: 'paused' },
      { device_id: '', config_name: 'Global', status: 'running' },
    ]);
    expect(statuses.size).toBe(2);
    expect(statuses.get('a')).toEqual({ status: 'error', details: ['Daily · 运行中', 'Event · 异常'] });
    expect(statuses.get('b')?.status).toBe('paused');
  });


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

  it('uses actual screen orientation, caps the width and reclaims hidden header space', () => {
    expect(pictureBox(1100, 16 / 9, 25, 43, 10)).toEqual({ width: 330, height: 223 });
    expect(pictureBox(1100, 9 / 16, 25, 43, 10)).toEqual({ width: 190, height: 363 });
    expect(pictureBox(266, 16 / 9, 150, 43, 10)).toEqual({ width: 266, height: 187 });
    expect(pictureBox(2000, 16 / 9, 150, 2, 2)).toEqual({ width: 1922, height: 1082 });
  });

  it('fits one column of four linked cards and scrolls any additional rows', () => {
    expect(linkedRowHeight(844, 4, 12)).toBe(202);
    expect(linkedRowHeight(844, 12, 12)).toBe(202);
    expect(linkedRowHeight(844, 2, 12)).toBe(416);
    expect(pictureBox(650, 16 / 9, 0, 43, 10, 202)).toEqual({ width: 292, height: 201 });
  });

  it('keeps device orientation and rotates only mismatched forced directions', () => {
    expect(displayAngle('device', 2, 0.5)).toBe(0);
    expect(displayAngle('portrait', 2, 2)).toBe(90);
    expect(displayAngle('portrait', 0.5, 2)).toBe(0);
    expect(displayAngle('landscape', 0.5, 0.5)).toBe(90);
    expect(displayAngle('landscape', 2, 0.5)).toBe(0);
    expect(displayAngle('landscape', 1, 2)).toBe(0);
  });

  it('auto-rotates landscape only when a tall viewport gains more than 20% area', () => {
    expect(displayAngle('auto', 2, 0.5)).toBe(90);
    expect(displayAngle('auto', 1.1, 0.5)).toBe(90);
    expect(displayAngle('auto', 1.09, 0.5)).toBe(0);
    expect(displayAngle('auto', 2, 0.95)).toBe(0);
    expect(displayAngle('auto', 2, 1.5)).toBe(0);
    expect(displayAngle('auto', 0.5, 2)).toBe(0);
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

it('keeps a local FrameBus stream usable independently of the ADB heartbeat', () => {
  const local = { id: 'a', adb_ok: false, framebus: true, video_source: 'framebus', framebus_ready: true };
  expect(normalizeDevice(local)).toMatchObject({ online: true, videoSource: 'framebus' });
  expect(normalizeDevice({ ...local, enabled: false }).online).toBe(false);
  expect(normalizeDevice({ ...local, framebus_ready: false }).online).toBe(false);
  expect(normalizeDevice({ ...local, video_source: 'scrcpy' }).online).toBe(false);
  expect(normalizeDevice({ ...local, session: { video_source: 'scrcpy' } }).videoSource).toBe('scrcpy');
});

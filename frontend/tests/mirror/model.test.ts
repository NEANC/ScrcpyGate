import { describe, expect, it } from 'vitest';
import { canControlDevice, displayAngle, fitGrid, normalizeDevice, previewStatuses, selectVisibleDevices } from '../../src/mirror/model';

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

  it('uses the widest source in each column and reserves minimum width for narrow screens', () => {
    expect(fitGrid(580, 700, [0.5, 1.5, 0.6, 2])).toEqual({ widths: [158, 410], height: 200 });
    expect(fitGrid(580, 700, [2, 0.6, 1.5, 0.5])).toEqual({ widths: [410, 158], height: 200 });
  });

  it('optimizes common picture height within the available rows and columns', () => {
    expect(fitGrid(374, 720, Array(6).fill(9 / 16))).toEqual({ widths: [158, 158], height: 189 });
    expect(fitGrid(1000, 780, Array(4).fill(16 / 9))).toEqual({ widths: [494, 494], height: 272.25 });
    expect(fitGrid(420, 250, [1, 1], 0, 20, 60)).toEqual({ widths: [200, 200], height: 190 });
  });

  it('wraps at the exact manual breakpoint and fits the same devices to the available shape', () => {
    const pair = [16 / 9, 16 / 9];
    expect(fitGrid(671, 847, pair, 330).widths).toEqual([330]);
    expect(fitGrid(672, 847, pair, 330).widths).toEqual([330, 330]);
    expect(fitGrid(320, 220, pair)).toEqual({ widths: [154, 154], height: 81 });
    expect(fitGrid(616, 847, pair).widths).toHaveLength(1);
    expect(fitGrid(616, 847, pair).height).toBeCloseTo(340.875);
    const four = Array(4).fill(16 / 9);
    expect(fitGrid(1691, 847, four, 522).widths).toEqual([522, 522, 522]);
    expect(fitGrid(1691, 847, four).widths).toHaveLength(2);
    expect(fitGrid(1691, 300, four).widths).toHaveLength(4);
    expect(fitGrid(330, 1200, four).widths).toHaveLength(1);
  });

  it('balances scrolling rows when the pictures would be too small', () => {
    expect(fitGrid(302, 450, Array(6).fill(9 / 16))).toEqual({ widths: [145, 145], height: 99 });
    expect(fitGrid(302, 370, Array(6).fill(9 / 16))).toEqual({ widths: [145, 145], height: 0 });
    expect(fitGrid(708, 200, Array(5).fill(0.5))).toEqual({ widths: [132, 132, 132, 132, 132], height: 157 });
    expect(fitGrid(120, 500, [0.5])).toEqual({ widths: [120], height: 220 });
    expect(fitGrid(0, 0, [])).toEqual({ widths: [0], height: 0 });
  });

  it('keeps manual zoom widths unless the viewport is narrower', () => {
    expect(fitGrid(1100, 640, Array(4).fill(16 / 9), 450)).toEqual({ widths: [450, 450], height: 0 });
    expect(fitGrid(302, 450, [1, 2], 450)).toEqual({ widths: [302], height: 0 });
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

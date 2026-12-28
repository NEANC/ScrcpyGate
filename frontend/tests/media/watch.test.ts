import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { joinWatch, resumeWatch, watchWarning } from '../../src/media/watch';

const stop = vi.fn(),
  send = vi.fn();
const leaves: (() => void)[] = [];
// Join an isolated tab using the real per-document clock.
function join(grid = false) {
  const entry = joinWatch({ grid, send, stop });
  leaves.push(entry.leave);
  return entry;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
});
afterEach(() => {
  for (const leave of leaves.splice(0)) leave();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('reports trusted activity to all tiles using one timer and removes it with the last tile', () => {
  const a = join(true),
    b = join(true);
  a.update({ viewer_idle_minutes: 1, viewer_grid_idle_enabled: false });
  expect(vi.getTimerCount()).toBe(1);
  send.mockClear();
  vi.advanceTimersByTime(75000);
  expect(stop).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(10);
  document.dispatchEvent(new Event('pointerdown'));
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ active: true }));
  a.leave();
  resumeWatch();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'viewer_activity', active: true, idleMs: 0 }));
  b.leave();
  expect(vi.getTimerCount()).toBe(0);
});

it('warns before idle timeout, allows explicit resume and checks a frozen tab before resetting it', () => {
  const tile = join();
  tile.update({ viewer_idle_minutes: 1, viewer_warning_seconds: 5 });
  vi.advanceTimersByTime(56000);
  expect(watchWarning.value).toEqual({ mode: 'idle', seconds: 4 });
  resumeWatch();
  expect(watchWarning.value).toBeUndefined();
  vi.setSystemTime(Date.now() + 60010);
  window.dispatchEvent(new Event('focus'));
  expect(send).toHaveBeenCalledWith({ type: 'viewer_end', mode: 'idle' });
  expect(stop).toHaveBeenCalledTimes(1);
});

it('accumulates short returns to the tab and resets only after the focus threshold', () => {
  join().update({
    viewer_focus_enabled: true,
    viewer_focus_grace_seconds: 3,
    viewer_focus_timeout_seconds: 6,
    viewer_focus_reset_seconds: 3,
    viewer_warning_seconds: 8,
  });
  window.dispatchEvent(new Event('blur'));
  vi.advanceTimersByTime(5000);
  expect(watchWarning.value).toEqual({ mode: 'blur', seconds: 4 });
  window.dispatchEvent(new Event('focus'));
  vi.advanceTimersByTime(3000);
  window.dispatchEvent(new Event('blur'));
  vi.advanceTimersByTime(5000);
  window.dispatchEvent(new Event('focus'));
  vi.advanceTimersByTime(1000);
  window.dispatchEvent(new Event('blur'));
  vi.advanceTimersByTime(3000);
  expect(stop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  expect(stop).toHaveBeenCalledWith('blur');
});

it('keeps hard limits and control idle release server-owned and accepts new deadlines', () => {
  const tile = join();
  tile.update({ viewer_warning_seconds: 6, control_idle_minutes: 1 }, 5);
  vi.advanceTimersByTime(1000);
  expect(watchWarning.value).toEqual({ mode: 'limit', seconds: 4 });
  tile.update(undefined, 0);
  expect(watchWarning.value).toBeUndefined();
  tile.control(true);
  vi.advanceTimersByTime(55000);
  expect(watchWarning.value).toEqual({ mode: 'control', seconds: 5 });
  tile.control(false);
  expect(watchWarning.value).toBeUndefined();
  expect(stop).not.toHaveBeenCalled();
});

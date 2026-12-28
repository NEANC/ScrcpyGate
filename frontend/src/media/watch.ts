import { shallowRef } from 'vue';

type Mode = 'idle' | 'hidden' | 'blur' | 'control' | 'limit';
interface Tile {
  tick?: () => void;
  grid: boolean;
  send: (data: Record<string, unknown>) => void;
  stop: (reason: Mode | 'manual') => void;
  controlAt?: number;
  limit?: number;
}
type Policy = Record<string, boolean | number>;
export const watchWarning = shallowRef<{ mode: Mode; seconds: number }>();
const tiles = new Set<Tile>();
let policy: Policy = {};
let events: AbortController;
let clock = 0,
  flush = 0,
  lastInput = 0,
  lastReport = 0,
  paused = 0;
let hidden: number | undefined, blur: number | undefined, returned: number | undefined;
let focused = true;

// One clock per document, with a distinct server deadline per video.
function report(active: boolean) {
  const now = (lastReport = Date.now());
  const blurMs = now - (blur ?? now);
  for (const tile of tiles)
    tile.send({
      type: 'viewer_activity',
      active,
      idleMs: now - lastInput,
      blur: blur !== undefined,
      blurMs,
      awayMs: blur === undefined ? 0 : paused + blurMs,
      hidden: hidden !== undefined,
      hiddenMs: now - (hidden ?? now),
    });
}

// Explicit stop leaves no auto-reconnect or outstanding control lease.
export function stopWatch(mode: Mode | 'manual' = 'manual') {
  for (const tile of [...tiles]) {
    if (mode !== 'manual') tile.send({ type: 'viewer_end', mode });
    tile.stop(mode);
  }
}

// Only local idle, hidden and blur limits may stop the group. Hard limits remain server-owned.
function deadlines(now: number) {
  const due: { mode: Mode; at: number }[] = [];
  if (policy.viewer_focus_enabled) {
    const start = (blur ?? now) - paused + Number(policy.viewer_focus_grace_seconds) * 1000;
    if (blur !== undefined && now >= start)
      due.push({
        mode: hidden === undefined ? 'blur' : 'hidden',
        at: start + Number(policy.viewer_focus_timeout_seconds) * 1000,
      });
  } else {
    if (hidden !== undefined && policy.viewer_hidden_stop_enabled)
      due.push({ mode: 'hidden', at: hidden + Number(policy.viewer_hidden_stop_minutes) * 60000 });
    if (blur !== undefined && policy.viewer_blur_stop_enabled)
      due.push({ mode: 'blur', at: blur + Number(policy.viewer_blur_stop_minutes) * 60000 });
    if (policy.viewer_idle_minutes && (policy.viewer_grid_idle_enabled || [...tiles].some((t) => !t.grid)))
      due.push({ mode: 'idle', at: lastInput + Number(policy.viewer_idle_minutes) * 60000 });
  }
  for (const tile of tiles) {
    if (!policy.viewer_focus_enabled && tile.limit && tile.limit > now) due.push({ mode: 'limit', at: tile.limit });
    if (tile.controlAt !== undefined && policy.control_idle_minutes) {
      const at = tile.controlAt + Number(policy.control_idle_minutes) * 60000;
      if (at > now) due.push({ mode: 'control', at });
    }
  }
  const next = due.sort((a, b) => a.at - b.at)[0];
  const seconds = next ? Math.ceil((next.at - now) / 1000) : 0;
  if (next && seconds <= 0) {
    stopWatch(next.mode);
    return false;
  }
  watchWarning.value =
    next && seconds <= Number(policy.viewer_warning_seconds) ? { mode: next.mode, seconds } : undefined;
  return true;
}

// On return from a frozen tab, check the previous deadline before resetting focus.
function evaluate(change = false) {
  const now = Date.now();
  if (!tiles.size || (change && !deadlines(now))) return;
  hidden = document.hidden ? (hidden ?? now) : undefined;
  if (returned !== undefined && now - returned >= Number(policy.viewer_focus_reset_seconds) * 1000) {
    paused = 0;
    returned = undefined;
  }
  if (document.hidden || !focused) {
    blur ??= now;
    returned = undefined;
  } else if (blur !== undefined) {
    paused += now - blur;
    returned = now;
    blur = undefined;
  }
  if (deadlines(now) && (change || now - lastReport >= 15000)) report(false);
}

// Rate-limit trusted input while allowing the warning button to resume immediately.
export function resumeWatch(event?: Event) {
  if (
    !tiles.size ||
    document.hidden ||
    (event &&
      (!event.isTrusted ||
        (event.target instanceof Element && event.target.closest('[data-countdown]')) ||
        (event.type === 'pointermove' && !(event as PointerEvent).buttons)))
  )
    return;
  const now = Date.now();
  if (!deadlines(now)) return;
  lastInput = now;
  if (!event || watchWarning.value?.mode === 'idle' || now - lastReport >= 1000) {
    clearTimeout(flush);
    flush = 0;
    report(true);
  } else if (!flush)
    flush = window.setTimeout(() => {
      flush = 0;
      report(true);
    }, 1000);
  if (watchWarning.value) deadlines(now);
}

// Register global listeners once and abort them as a group after the final socket closes.
export function joinWatch(tile: Tile) {
  if (!tiles.size) {
    lastInput = Date.now();
    focused = document.hasFocus();
    events = new AbortController();
    const { signal } = events;
    for (const name of ['pointerdown', 'pointerup', 'pointermove', 'keydown', 'wheel', 'input'])
      document.addEventListener(name, resumeWatch, { signal, capture: true, passive: true });
    window.addEventListener(
      'focus',
      () => {
        focused = true;
        evaluate(true);
      },
      { signal },
    );
    window.addEventListener(
      'blur',
      () => {
        focused = false;
        evaluate(true);
      },
      { signal },
    );
    document.addEventListener('visibilitychange', () => evaluate(true), { signal });
    clock = window.setInterval(() => {
      evaluate();
      for (const item of tiles) item.tick?.();
    }, 1000);
  }
  tiles.add(tile);
  return {
    update(settings?: Policy, limit?: number) {
      if (settings) policy = settings;
      if (limit !== undefined) tile.limit = limit > 0 ? Date.now() + limit * 1000 : undefined;
      evaluate(true);
    },
    control(held: boolean) {
      tile.controlAt = held ? Date.now() : undefined;
      if (!held || watchWarning.value?.mode === 'control') evaluate();
    },
    leave() {
      if (!tiles.delete(tile)) return;
      if (tiles.size) return evaluate();
      events.abort();
      clearInterval(clock);
      clearTimeout(flush);
      flush = lastReport = paused = 0;
      hidden = blur = returned = watchWarning.value = undefined;
      policy = {};
    },
  };
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViewer, setTargets, type Viewer, type ViewerOptions } from '../../src/media';
import * as rtc from '../../src/media/rtc';
import { isNewerSequence, parseRawPacket, RawStartupQueue, type JMuxerPlayer } from '../../src/media/raw-v2';

const { muxerFeed } = vi.hoisted(() => ({ muxerFeed: vi.fn() }));
vi.mock('jmuxer', () => ({
  default: class {
    mseReady = true;
    frameDuration = 33;
    feed = muxerFeed;
    destroy = vi.fn();
    constructor(_options: unknown) {}
  },
}));

class FakeSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = 'blob';
  sent: Array<string | ArrayBuffer> = [];
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(readonly url: string) {
    super();
    sockets.push(this);
  }
  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent('close'));
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
    this.dispatchEvent(new Event('open'));
  }
  message(data: string | ArrayBuffer): void {
    const event = new MessageEvent('message', { data });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }
}

const sockets: FakeSocket[] = [];

function packet(sequence: number, keyframe = true): ArrayBuffer {
  const payload = Uint8Array.of(0, 0, 1, keyframe ? 0x65 : 0x41);
  const bytes = new ArrayBuffer(32 + payload.length);
  const view = new DataView(bytes);
  view.setUint32(0, 0x53475632);
  view.setUint8(4, 1);
  view.setUint8(5, keyframe ? 1 : 0);
  view.setUint16(6, 32);
  view.setUint32(8, sequence);
  view.setUint32(12, 1);
  view.setBigUint64(16, 1_700_000_000_000_000n + BigInt(sequence) * 33_000n);
  view.setUint16(24, 720);
  view.setUint16(26, 1280);
  view.setUint32(28, payload.length);
  new Uint8Array(bytes, 32).set(payload);
  return bytes;
}

function setup(mountRtc?: () => Promise<HTMLVideoElement>, playback?: Pick<ViewerOptions, 'grid' | 'mountCanvas' | 'onStats' | 'inspecting'>): {
  video: HTMLVideoElement;
  viewer: Viewer;
  state: ReturnType<typeof vi.fn>;
  control: ReturnType<typeof vi.fn>;
  frame: ReturnType<typeof vi.fn>;
  notice: ReturnType<typeof vi.fn>;
} {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    videoWidth: { value: 720, configurable: true },
    videoHeight: { value: 1280, configurable: true },
    readyState: { value: 2, configurable: true },
  });
  video.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 720,
    bottom: 1280,
    width: 720,
    height: 1280,
    toJSON() {},
  });
  video.load = vi.fn();
  video.setPointerCapture = vi.fn();
  const notice = vi.fn();
  const state = vi.fn(),
    control = vi.fn(),
    frame = vi.fn();
  const viewer = createViewer(video, {
    deviceId: 'test-device',
    mountRtc,
    ...playback,
    onState: state,
    onControl: control,
    onNotice: notice,
    onFrame: frame,
  });
  return { video, viewer, state, control, frame, notice };
}

// Deliver a real frame before exercising an authorized control socket.
async function play(viewer: Viewer, upstream = 'adb-direct') {
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 'test' }));
  await viewer.start();
  const socket = sockets.at(-1)!;
  socket.open();
  socket.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2', video_upstream: upstream }));
  socket.message(packet(1));
  await vi.dynamicImportSettled();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sockets.splice(0);
  setTargets(() => []);
});

describe('Raw v2 video', () => {
  it.each([true, false])('honors WebSocket-only playback only inside a compatible client (%s)', async (alasNative) => {
    vi.stubGlobal('RedawnClient', { api: 1, alasNative });
    vi.stubGlobal('__rdForceRelay', true);
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 'test' }));
    const mountRtc = vi.fn();
    const { viewer } = setup(mountRtc);
    await viewer.start();
    const socket = sockets[0];
    const query = new URL(socket.url).searchParams;
    expect(query.has('rtc')).toBe(!alasNative);
    expect(query.has('view')).toBe(false);
    socket.open();
    if (alasNative) {
      socket.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2', rtc: true, rtc_epoch: 1 }));
      expect(mountRtc).not.toHaveBeenCalled();
    }
    viewer.destroy();
  });

  it('validates packet framing and wraps sequence numbers', () => {
    expect(parseRawPacket(packet(7)).sequence).toBe(7);
    expect(isNewerSequence(0, 0xffff_ffff)).toBe(true);
    expect(isNewerSequence(7, 7)).toBe(false);
    const malformed = packet(8).slice(0);
    new DataView(malformed).setUint32(28, 999);
    expect(() => parseRawPacket(malformed)).toThrow('raw-v2-payload-length');
  });

  it('keeps a decodable keyframe chain and discards a sequence gap', () => {
    const queue = new RawStartupQueue();
    const frames: number[] = [];
    const player: JMuxerPlayer = { mseReady: false, feed: (input) => frames.push(input.video[3]), destroy: vi.fn() };
    const video = document.createElement('video');
    queue.feed(player, video, parseRawPacket(packet(1)));
    queue.feed(player, video, parseRawPacket(packet(3, false)));
    player.mseReady = true;
    expect(queue.flush(player, video)).toBe(false);
    expect(frames).toEqual([]);
  });

  it('keeps only the newest contiguous startup chain and restores source cadence', () => {
    const queue = new RawStartupQueue();
    const frames: number[] = [];
    const player: JMuxerPlayer = { mseReady: false, feed: (f) => frames.push(f.duration), destroy: vi.fn() };
    const video = document.createElement('video');
    queue.feed(player, video, parseRawPacket(packet(1)));
    queue.feed(player, video, parseRawPacket(packet(2, false)));
    queue.feed(player, video, parseRawPacket(packet(3)));
    const next = parseRawPacket(packet(4, false));
    queue.feed(player, video, { ...next, publishedMs: next.publishedMs + 12 });
    player.mseReady = true;
    expect(queue.flush(player, video)).toBe(true);
    expect(frames).toEqual([33, 45]);
    expect(queue.flush(player, video)).toBe(false);
    queue.clear(player);
  });

  it('keeps a single keyframe during lazy loading', () => {
    vi.useFakeTimers();
    try {
      const queue = new RawStartupQueue();
      const player: JMuxerPlayer = { mseReady: false, feed: vi.fn(), destroy: vi.fn() };
      const video = document.createElement('video');
      queue.feed(player, video, { ...parseRawPacket(packet(1)), containsConfig: true });
      vi.advanceTimersByTime(800);
      player.mseReady = true;
      expect(queue.flush(player, video)).toBe(true);
      expect(player.feed).toHaveBeenCalledOnce();
      queue.clear(player);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still caps the deltas following a configured keyframe at 4 MiB', () => {
    const queue = new RawStartupQueue();
    queue.keep({ ...parseRawPacket(packet(1)), containsConfig: true });
    queue.keep({ ...parseRawPacket(packet(2, false)), payload: new Uint8Array(4_194_304) });
    expect(queue.current()).toHaveLength(2);
    queue.keep(parseRawPacket(packet(3, false)));
    expect(queue.current()).toHaveLength(0);
  });

  it('drops expired and oversized startup queues and cancels pending IDR retries on disposal', () => {
    vi.useFakeTimers();
    try {
      const queue = new RawStartupQueue();
      const player: JMuxerPlayer = { mseReady: false, feed: vi.fn(), destroy: vi.fn() };
      const video = document.createElement('video');
      const frame = parseRawPacket(packet(1));
      queue.feed(player, video, frame);
      vi.advanceTimersByTime(351);
      player.mseReady = true;
      expect(queue.flush(player, video)).toBe(false);
      player.mseReady = false;
      queue.feed(player, video, { ...frame, payload: new Uint8Array(4194305) });
      player.mseReady = true;
      expect(queue.flush(player, video)).toBe(false);
      queue.feed(player, video, frame);
      queue.clear(player);
      vi.advanceTimersByTime(500);
      expect(player.feed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Viewer lifecycle and input', () => {
  it('times accepted input and a later presentation separately without repeating or waiting on input', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const onStats = vi.fn();
    const { video, viewer } = setup(undefined, { onStats });
    let draw!: VideoFrameRequestCallback;
    video.requestVideoFrameCallback = vi.fn(cb => { draw = cb; return 42; });
    video.cancelVideoFrameCallback = vi.fn();
    try {
      await play(viewer);
      const lease = viewer.acquire();
      const ctrl = sockets[1];
      ctrl.open();
      ctrl.message(JSON.stringify({ type: 'hello', control_ack: true }));
      ctrl.message(JSON.stringify({ type: 'control_lock', ok: true }));
      expect(await lease).toBe(true);
      viewer.key(3);
      const request = JSON.parse(String(ctrl.sent.at(-2)));
      expect(request.type).toBe('control_base64');
      expect(atob(request.data)).toHaveLength(14);
      expect(ctrl.sent.at(-1)).toBeInstanceOf(ArrayBuffer);
      ctrl.message(JSON.stringify({ type: 'control_ack', token: request.token + 1 }));
      expect(video.requestVideoFrameCallback).not.toHaveBeenCalled();
      vi.advanceTimersByTime(37);
      ctrl.message(JSON.stringify({ type: 'control_ack', token: request.token }));
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ controlMs: 37, nextFrameMs: undefined }));
      vi.advanceTimersByTime(120);
      draw(performance.now(), {} as VideoFrameCallbackMetadata);
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ nextFrameMs: 157 }));
      vi.advanceTimersByTime(1000);
      viewer.key(3);
      const next = JSON.parse(String(ctrl.sent.at(-2)));
      ctrl.message(JSON.stringify({ type: 'control_ack', token: next.token }));
      const before = ctrl.sent.length;
      vi.advanceTimersByTime(6000);
      expect(ctrl.sent).toHaveLength(before);
      expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(42);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('reports a growing MSE backlog once per sample and clears it on a still screen', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const onStats = vi.fn();
    const { video, viewer } = setup(undefined, { onStats });
    try {
      await play(viewer);
      const ws = sockets[0];
      Object.defineProperty(video, 'buffered', { value: { length: 1, end: () => 0.7 } });
      const ack = () => {
        ws.message(JSON.stringify({ type: 'rate_probe', token: 'p' }));
        return JSON.parse(String(ws.sent.at(-1))).media;
      };
      await vi.advanceTimersByTimeAsync(1000);
      expect(ack()).toMatchObject({ backlogMs: 700 });
      expect(ack()).toBeUndefined();
      ws.message(packet(2, false));
      await vi.advanceTimersByTimeAsync(1000);
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ behind: true, backlogMs: 700 }));
      expect(video.currentTime).toBeCloseTo(0.58);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ack()).toBeUndefined();
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ behind: false, backlogMs: undefined }));
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('samples gateway cadence only in an open single-device diagnostic and rejects stale replies', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    let open = false;
    const onStats = vi.fn();
    const { viewer, video } = setup(undefined, { onStats, inspecting: () => open });
    video.getVideoPlaybackQuality = vi.fn(() => ({ totalVideoFrames: 20, droppedVideoFrames: 4 } as VideoPlaybackQuality));
    try {
      await play(viewer);
      const ws = sockets[0];
      const requests = () => ws.sent.map(v => JSON.parse(String(v))).filter(m => m.type === 'video_cadence');
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests()).toHaveLength(0);
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ rxFps: 1, presentFps: 16 }));
      open = true;
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests()).toHaveLength(1);
      const ask = requests()[0];
      expect(ask.windowMs).toBe(1000);
      const sample = { gatewayFrames: 27, gatewayGapMs: 104, sourcePtsGapMs: 33 };
      ws.message(JSON.stringify({ ...ask, token: ask.token + 1, sample }));
      expect(onStats).not.toHaveBeenCalledWith(expect.objectContaining({ cadence: sample }));
      ws.message(JSON.stringify({ ...ask, sample }));
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ cadence: sample }));
      open = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(requests()).toHaveLength(1);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('retains upstream reasons from hello and capture changes without echoing them', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 'test' }));
    const onStats = vi.fn();
    const { viewer } = setup(undefined, { onStats });
    try {
      await viewer.start();
      const socket = sockets[0];
      socket.open();
      socket.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2', rtc_fallback_reason: 'upstream_video' }));
      expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ rtcFallback: 'upstream_video' }));
      socket.message(JSON.stringify({ type: 'rtc_upstream_fallback', rtc_fallback_reason: 'upstream_ice_timeout' }));
      expect(onStats).toHaveBeenLastCalledWith(expect.objectContaining({ rtcFallback: 'upstream_ice_timeout' }));
      expect(socket.sent.join('')).not.toContain('rtc_fallback');
    } finally {
      viewer.destroy();
    }
  });

  it.each([
    { name: 'secure single view', native: true },
    { name: 'forced compatibility', preference: '0', native: false },
    { name: 'ordinary HTTP', secure: false, preference: '1', native: false },
    { name: 'missing decoder', decoder: false, native: false },
    { name: 'grid', grid: true, native: false },
    { name: 'legacy protocol', transport: 'legacy-annexb', native: false },
    { name: 'unspecified codec', codec: '', native: false },
  ])('selects the player automatically for $name', async ({
    native, preference = null, secure = true, decoder = true, grid = false, transport = 'raw-v2', codec = 'h264',
  }) => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 'test' }));
    vi.stubGlobal('isSecureContext', secure);
    vi.stubGlobal('VideoDecoder', decoder ? class {} : undefined);
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(preference);
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);
    const mountCanvas = vi.fn(async () => canvas);
    const { viewer } = setup(undefined, { grid, mountCanvas });
    try {
      await viewer.start();
      sockets[0].open();
      sockets[0].message(JSON.stringify({ type: 'hello', video_transport: transport, video_codec: codec }));
      expect(mountCanvas).toHaveBeenCalledTimes(native ? 1 : 0);
      if (native) expect(mountCanvas).toHaveBeenCalledWith(true);
      else {
        muxerFeed.mockClear();
        sockets[0].message(packet(1));
        await vi.dynamicImportSettled();
        expect(muxerFeed).toHaveBeenCalledOnce();
      }
    } finally {
      viewer.destroy();
    }
  });

  it('resumes after the emulator boots and cancels further retries on stop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, viewer_token: 'old' }))
      .mockResolvedValueOnce(Response.json({ ok: false, adb_state: 'offline' }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true, viewer_token: 'fresh' }));
    vi.stubGlobal('fetch', fetcher);
    const { viewer, state, frame } = setup();
    try {
      await viewer.start();
      for (const i of [0, 1]) {
        const socket = sockets[i];
        socket.open();
        socket.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2' }));
        socket.message(packet(1));
        await vi.dynamicImportSettled();
        expect(frame).toHaveBeenCalledTimes(i + 1);
        socket.onclose!(new CloseEvent('close', { code: 1012 }));
        expect(state).toHaveBeenLastCalledWith('retrying');
        if (i === 0) {
          await vi.advanceTimersByTimeAsync(14_000);
          expect(sockets[1]?.url).toContain('viewer_token=fresh');
        }
      }
      await viewer.stop();
      await vi.advanceTimersByTimeAsync(150_000);
      expect(fetcher).toHaveBeenCalledTimes(4);
      expect(state).toHaveBeenLastCalledWith('idle');
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('ends recovery when access is revoked while the emulator is restarting', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, viewer_token: 'old' }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }));
    vi.stubGlobal('fetch', fetcher);
    const { viewer, state } = setup();
    try {
      await viewer.start();
      sockets[0].onclose!(new CloseEvent('close', { code: 1012 }));
      await vi.advanceTimersByTimeAsync(150_000);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(state.mock.calls.at(-1)?.[0]).toBe('error');
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('makes a single reservation for a repeated grid start and reports measured video RTT', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const fetcher = vi.fn(async (_url: string, _params: RequestInit) =>
      Response.json({ ok: true, viewer_token: 'one' }),
    );
    vi.stubGlobal('fetch', fetcher);
    const { video } = setup();
    const stats = vi.fn();
    const viewer = createViewer(video, {
      grid: true,
      fps: 5,
      deviceId: 'dev-1',
      onStats: stats,
      onState: vi.fn(),
      onControl: vi.fn(),
      onNotice: vi.fn(),
    });
    try {
      await Promise.all([viewer.start(), viewer.start()]);
      await viewer.start();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(fetcher.mock.calls[0][1].body))).toEqual({ profile: 'grid', max_fps: 5 });
      const socket = sockets[0];
      socket.open();
      socket.message(JSON.stringify({ type: 'hello', client_id: 'a', video_transport: 'raw-v2', rtc: true }));
      socket.message(packet(1));
      expect(viewer.clientId).toBe('a');
      expect(socket.url).toContain('view=grid');
      await vi.advanceTimersByTimeAsync(1100);
      const ping = socket.sent.map((x) => JSON.parse(String(x))).find((x) => x.type === 'video_ping');
      expect(ping.token).toBeGreaterThan(0);
      socket.message(JSON.stringify({ type: 'video_pong', token: ping.token }));
      expect(stats).toHaveBeenCalledWith(expect.objectContaining({ rttMs: expect.any(Number) }));
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('stops a late reservation without reviving a stopped viewer', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    let ready!: (value: Response) => void;
    const fetcher = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          ready = resolve;
        }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetcher);
    const { viewer, state } = setup();
    const start = viewer.start();
    await viewer.stop();
    ready(Response.json({ ok: true, viewer_token: 'late' }));
    await start;
    expect(sockets).toHaveLength(0);
    expect(state.mock.calls.at(-1)?.[0]).toBe('idle');
    expect(fetcher.mock.calls[1][0]).toContain('/mirror/stop-self');
    viewer.destroy();
  });

  it('coalesces a pending acquire and releases it even before the socket has opened', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { viewer } = setup();
    const a = viewer.acquire(),
      b = viewer.acquire();
    expect(sockets).toHaveLength(1);
    viewer.destroy();
    expect(await Promise.all([a, b])).toEqual([false, false]);
    expect(viewer.owned).toBe(false);
    expect(await viewer.acquire()).toBe(false);
  });

  it('binds the viewer ID, acknowledges rate probes and never retries a server stop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const fetcher = vi.fn(async () => Response.json({ ok: true, viewer_token: 'temporary' }));
    vi.stubGlobal('fetch', fetcher);
    const { viewer, state } = setup();
    try {
      await viewer.start();
      const stream = sockets[0];
      stream.open();
      stream.message(JSON.stringify({ type: 'hello', client_id: 'v1', video_transport: 'raw-v2' }));
      stream.message(JSON.stringify({ type: 'rate_probe', token: 'probe' }));
      expect(stream.sent.some((x) => typeof x === 'string' && JSON.parse(x).type === 'rate_ack')).toBe(true);
      const acquiring = viewer.acquire();
      const lease = sockets[1];
      lease.open();
      await Promise.resolve();
      expect(lease.sent).toContain(JSON.stringify({ type: 'bind_viewer', id: 'v1' }));
      lease.message(JSON.stringify({ type: 'control_lock', ok: true }));
      expect(await acquiring).toBe(true);
      stream.onclose!(new CloseEvent('close', { code: 4412, reason: 'viewer ended' }));
      await vi.advanceTimersByTimeAsync(35000);
      expect(viewer.owned).toBe(false);
      expect(lease.readyState).toBe(3);
      expect(state.mock.calls.at(-1)?.[0]).toBe('idle');
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('keeps control on an input failure without replaying it, but honors revocation', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { viewer, notice } = setup();
    const acquired = viewer.acquire();
    const socket = sockets[0];
    socket.open();
    socket.message(JSON.stringify({ type: 'control_lock', ok: true }));
    expect(await acquired).toBe(true);
    const before = socket.sent.slice();
    socket.message(JSON.stringify({ type: 'input_error' }));
    socket.message(JSON.stringify({ type: 'input_error' }));
    expect(viewer.owned).toBe(true);
    expect(socket.readyState).toBe(FakeSocket.OPEN);
    expect(socket.sent).toEqual(before);
    expect(notice).toHaveBeenCalledTimes(1);
    socket.message(JSON.stringify({ type: 'control_released', reason: 'takeover' }));
    expect(viewer.owned).toBe(false);
    expect(socket.readyState).toBe(3);
    viewer.destroy();
  });

  async function controlledViewer() {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 'switch' }));
    const { viewer } = setup();
    await viewer.start();
    const video = sockets.at(-1)!;
    video.open();
    video.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2', client_id: 'first' }));
    video.message(packet(1));
    await vi.dynamicImportSettled();
    const acquired = viewer.acquire(true);
    const control = sockets.at(-1)!;
    control.open();
    control.message(JSON.stringify({ type: 'control_lock', ok: true }));
    expect(await acquired).toBe(true);
    return { viewer, video, control };
  }

  it('recovers an interrupted lease only after the replacement viewer displays a frame', async () => {
    vi.useFakeTimers();
    const { viewer, video } = await controlledViewer();
    try {
      viewer.key(3);
      video.onclose!(new CloseEvent('close', { code: 1012 }));
      expect(viewer.owned).toBe(false);
      await vi.advanceTimersByTimeAsync(1500);
      const replacement = sockets[2];
      replacement.open();
      replacement.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2', client_id: 'next' }));
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(3);
      replacement.message(packet(1));
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets).toHaveLength(4);
      const restored = sockets[3];
      restored.open();
      expect(restored.sent.map(data => JSON.parse(String(data)))).toEqual([
        { type: 'bind_viewer', id: 'next' },
        { type: 'acquire_control', force: false, only_if_free: true },
      ]);
      expect(viewer.owned).toBe(false);
      restored.message(JSON.stringify({ type: 'control_lock', ok: true }));
      expect(viewer.owned).toBe(true);
      expect(restored.sent.some(p => p instanceof ArrayBuffer)).toBe(false);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('reconnects control alone, stops on refusal and never forces a takeover', async () => {
    vi.useFakeTimers();
    const { viewer, control } = await controlledViewer();
    try {
      control.onclose!(new CloseEvent('close', { code: 1006 }));
      await vi.advanceTimersByTimeAsync(600);
      expect(sockets).toHaveLength(3);
      sockets[2].open();
      expect(JSON.parse(String(sockets[2].sent.at(-1)))).toEqual({
        type: 'acquire_control', force: false, only_if_free: true,
      });
      sockets[2].message(JSON.stringify({ type: 'control_lock', ok: false, owner: 'new tab' }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(3);
      expect(viewer.owned).toBe(false);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it.each(['release', 'takeover', 'idle', 'forbidden', 'stop', 'destroy'])(
    'does not reconnect after %s',
    async reason => {
      vi.useFakeTimers();
      const { viewer, control } = await controlledViewer();
      try {
        if (reason === 'takeover' || reason === 'idle') {
          control.message(JSON.stringify({ type: 'control_released', reason }));
        } else if (reason === 'forbidden') control.onclose!(new CloseEvent('close', { code: 4403 }));
        else {
          control.onclose!(new CloseEvent('close', { code: 1006 }));
          if (reason === 'stop') await viewer.stop();
          else if (reason === 'destroy') viewer.destroy();
          else viewer.release();
        }
        await vi.advanceTimersByTimeAsync(30_000);
        expect(viewer.owned).toBe(false);
        expect(sockets).toHaveLength(2);
      } finally {
        viewer.destroy();
        vi.useRealTimers();
      }
    },
  );

  it('bounds recovery attempts when control stays offline', async () => {
    vi.useFakeTimers();
    const { viewer, control } = await controlledViewer();
    try {
      control.onclose!(new CloseEvent('close', { code: 1006 }));
      for (const wait of [500, 1500, 3000]) {
        await vi.advanceTimersByTimeAsync(wait);
        sockets.at(-1)!.onclose!(new CloseEvent('close', { code: 1006 }));
      }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(5);
      expect(viewer.owned).toBe(false);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('drops the previous lease callback instead of overriding a new grant', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { viewer } = setup();
    const first = viewer.acquire();
    sockets[0].open();
    await Promise.resolve();
    sockets[0].message(JSON.stringify({ type: 'control_lock', ok: true }));
    await first;
    const late = sockets[0].onclose;
    viewer.release();
    const second = viewer.acquire();
    sockets[1].open();
    await Promise.resolve();
    sockets[1].message(JSON.stringify({ type: 'control_lock', ok: true }));
    expect(await second).toBe(true);
    late?.(new CloseEvent('close'));
    expect(viewer.owned).toBe(true);
    viewer.destroy();
  });

  it('starts playback, reports the first frame, and rejects stale frames', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    muxerFeed.mockReset();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, viewer_token: 'one-use' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { viewer, state, frame } = setup();
    await viewer.start();
    const videoSocket = sockets[0];
    videoSocket.open();
    videoSocket.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2' }));
    await vi.dynamicImportSettled();
    videoSocket.message(packet(2));
    videoSocket.message(packet(1));
    videoSocket.message(packet(4, false));
    videoSocket.message(packet(5));
    expect(state).toHaveBeenCalledWith('playing');
    expect(frame).toHaveBeenCalledTimes(1);
    expect(muxerFeed).toHaveBeenCalledTimes(2);
    expect(videoSocket.sent).toContain(JSON.stringify({ type: 'player_reset' }));
    viewer.destroy();
  });

  it('coalesces a second keyframe request during cooldown and cancels it on recovery', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const { viewer } = setup();
    try {
      await play(viewer);
      const socket = sockets[0];
      const reset = JSON.stringify({ type: 'player_reset' });
      socket.message(packet(3, false));
      socket.message(packet(4));
      await vi.advanceTimersByTimeAsync(400);
      socket.message(packet(6, false));
      socket.message(packet(8, false));
      await vi.advanceTimersByTimeAsync(599);
      expect(socket.sent.filter((m) => m === reset)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.sent.filter((m) => m === reset)).toHaveLength(2);
      socket.message(packet(9));
      socket.message(packet(11, false));
      socket.message(packet(12));
      await vi.advanceTimersByTimeAsync(1100);
      expect(socket.sent.filter((m) => m === reset)).toHaveLength(2);
      socket.message(packet(14, false));
      socket.message(packet(16, false));
      await viewer.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      viewer.destroy();
      vi.useRealTimers();
    }
  });

  it('buffers legacy parameter sets while loading and ignores a retired import', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 'one' }));
    muxerFeed.mockReset();
    for (const stop of [true, false]) {
      const { viewer } = setup();
      await viewer.start();
      const socket = sockets.at(-1)!;
      socket.open();
      socket.message(JSON.stringify({ type: 'hello', video_transport: 'legacy-annexb' }));
      for (const nal of [7, 8, 5]) socket.message(Uint8Array.of(0, 0, 1, nal).buffer);
      if (stop) viewer.destroy();
      await vi.dynamicImportSettled();
      expect(muxerFeed.mock.calls.map(([frame]) => frame.video[3])).toEqual(stop ? [] : [7, 8, 5]);
      if (!stop) viewer.destroy();
    }
  });

  it('releases a drag at the original resolution before RTC takes over', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    let show!: () => void;
    vi.spyOn(rtc, 'openReceiver').mockImplementation((_screen, h) => {
      show = h.show;
      return { close: vi.fn(), answer: vi.fn(), feedback: vi.fn(), decoderFallback: undefined };
    });
    const { video, viewer } = setup(async () => setup().video);
    await play(viewer);
    sockets[0].message(JSON.stringify({ type: 'rtc_ready', rtc_epoch: 1 }));
    const acquired = viewer.acquire();
    sockets[1].open();
    sockets[1].message(JSON.stringify({ type: 'control_lock', ok: true }));
    await acquired;
    video.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerId: 3, clientX: 40, clientY: 30 }));
    video.load = () => Object.defineProperties(video, { videoWidth: { value: 0 }, videoHeight: { value: 0 } });
    show();
    const up = new DataView(sockets[1].sent.at(-1) as ArrayBuffer);
    viewer.destroy();
    expect([up.getUint8(1), up.getUint16(18), up.getUint16(20)]).toEqual([1, 720, 1280]);
  });

  it('filters unsupported local and synchronized commands without releasing direct controls', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const devices = [setup().viewer, setup().viewer];
    for (const [i, viewer] of devices.entries()) {
      await play(viewer, i ? 'adb-direct' : 'framebus');
      const acquired = viewer.acquire();
      sockets.at(-1)!.open();
      sockets.at(-1)!.message(JSON.stringify({ type: 'control_lock', ok: true }));
      await acquired;
    }
    setTargets(() => devices);
    const packets = (i: number) => sockets[i].sent.filter(p => p instanceof ArrayBuffer);
    devices[0].text('粘贴');
    expect(devices[0].send(Uint8Array.of(5).buffer)).toBe(false);
    expect(packets(3)).toHaveLength(0);
    devices[1].text('paste');
    expect(packets(1)).toHaveLength(0);
    expect(packets(3)).toHaveLength(1);
    devices[0].key(4);
    expect(packets(1)).toHaveLength(2);
    expect(packets(3)).toHaveLength(3);
    expect(devices[0].owned).toBe(true);
    devices.forEach(v => v.destroy());
  });

  it('releases a synchronized press once before a target leaves and keeps outsiders independent', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const devices = [setup().viewer, setup().viewer, setup().viewer];
    for (const viewer of devices) {
      await play(viewer);
      const acquire = viewer.acquire();
      sockets.at(-1)!.open();
      sockets.at(-1)!.message(JSON.stringify({ type: 'control_lock', ok: true }));
      await acquire;
    }
    setTargets(() => devices.slice(0, 2));
    const packets = (i: number) => sockets[i].sent.filter((x): x is ArrayBuffer => x instanceof ArrayBuffer);
    devices[2].key(4);
    expect(packets(1)).toHaveLength(0);
    devices[0].send(new ArrayBuffer(14));
    devices[1].cancelInput!();
    devices[1].cancelInput!();
    expect(packets(3).map(p => new DataView(p).getUint8(1))).toEqual([0, 1]);
    devices[0].text('同步');
    expect(packets(1)).toHaveLength(2);
    expect(packets(3)).toHaveLength(3);
    expect(packets(3).at(-1)).toEqual(packets(1).at(-1));
    expect(packets(5)).toHaveLength(2);
    devices.forEach(v => v.destroy());
  });

  it('blocks stale local and synchronized input until a new frame', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, viewer_token: 't' }));
    const hooks: Parameters<typeof rtc.openReceiver>[1][] = [];
    vi.spyOn(rtc, 'openReceiver').mockImplementation((_screen, h) => {
      hooks.push(h);
      return { close: vi.fn(), answer: vi.fn(), feedback: vi.fn(), decoderFallback: 'transform' };
    });
    const screens = [setup().video, setup().video];
    const onStats = vi.fn();
    const pair = screens.map((screen) => setup(async () => screen, { onStats }).viewer);
    for (const [i, viewer] of pair.entries()) {
      await viewer.start();
      const stream = sockets[i * 2];
      stream.open();
      stream.message(JSON.stringify({ type: 'hello', video_transport: 'raw-v2', rtc: true, rtc_epoch: 1 }));
      const acquiring = viewer.acquire();
      const control = sockets[i * 2 + 1];
      control.open();
      control.message(JSON.stringify({ type: 'control_lock', ok: true }));
      await acquiring;
      expect(viewer.send(Uint8Array.of(5).buffer)).toBe(false);
      hooks[i].show();
    }
    setTargets(() => pair);
    const packets = (i: number) => sockets[i].sent.filter((x): x is ArrayBuffer => x instanceof ArrayBuffer);
    screens[0].dispatchEvent(Object.assign(new Event('pointerdown'), { pointerId: 3, clientX: 40, clientY: 30 }));
    expect(packets(3)).toHaveLength(1);
    hooks[1].suspend();
    pair[0].key(3);
    pair[1].text('ignored');
    expect(packets(3).map((x) => new DataView(x).getUint8(1))).toEqual([0, 1]);
    hooks[1].show();
    hooks[0].suspend();
    expect(packets(3)).toHaveLength(2);
    expect(pair[0].send(Uint8Array.of(5).buffer)).toBe(false);
    hooks[0].fallback('disconnected');
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ rtcFallback: 'disconnected', rtcDecoderFallback: 'transform' }));
    hooks[0].show();
    expect(pair[0].send(Uint8Array.of(5).buffer)).toBe(false);
    expect(pair[0].owned).toBe(true);
    sockets[0].message(packet(1));
    await vi.dynamicImportSettled();
    expect(pair[0].send(Uint8Array.of(5).buffer)).toBe(true);
    expect(sockets).toHaveLength(4);
    pair.forEach((viewer) => viewer.destroy());
  });

  it('sends touch only after the control lease is granted and releases it on teardown', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { video, viewer, control } = setup();
    await play(viewer);
    const pending = viewer.acquire();
    const socket = sockets[1];
    socket.open();
    await Promise.resolve();
    socket.message(JSON.stringify({ type: 'control_lock', ok: true }));
    expect(await pending).toBe(true);
    const down = new Event('pointerdown', { cancelable: true });
    Object.assign(down, { pointerId: 4, clientX: 360, clientY: 640 });
    video.dispatchEvent(down);
    const secondDown = new Event('pointerdown', { cancelable: true });
    Object.assign(secondDown, { pointerId: 5, clientX: 180, clientY: 320 });
    video.dispatchEvent(secondDown);
    const sent = socket.sent.filter((entry): entry is ArrayBuffer => entry instanceof ArrayBuffer);
    expect(sent).toHaveLength(2);
    expect(new DataView(sent[0]).getUint8(0)).toBe(2);
    expect(new DataView(sent[0]).getUint8(1)).toBe(0);
    expect(new DataView(sent[1]).getUint32(6)).toBe(5);
    viewer.text('中文');
    const textPacket = socket.sent.filter((entry): entry is ArrayBuffer => entry instanceof ArrayBuffer).at(-1)!;
    expect(new DataView(textPacket).getUint8(0)).toBe(9);
    viewer.text('a'.repeat(4095) + '中');
    const chunks = socket.sent.filter((entry): entry is ArrayBuffer => entry instanceof ArrayBuffer).slice(-2);
    expect(chunks.map((entry) => entry.byteLength)).toEqual([4109, 17]);
    expect(chunks.map((entry) => new DataView(entry).getUint8(0))).toEqual([9, 9]);
    viewer.release();
    expect(document.querySelector('textarea')).toBeNull();
    expect(control).toHaveBeenLastCalledWith(false, undefined);
    expect(socket.sent).toContain(JSON.stringify({ type: 'release_control' }));
  });

  it('keeps input disabled when the server denies the control lease', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const { video, viewer, control } = setup();
    const pending = viewer.acquire(false, true);
    const socket = sockets[0];
    socket.open();
    await Promise.resolve();
    socket.message(JSON.stringify({ type: 'control_lock', ok: false, owner: 'operator' }));
    expect(await pending).toBe(false);
    const down = new Event('pointerdown', { cancelable: true });
    Object.assign(down, { pointerId: 4, clientX: 360, clientY: 640 });
    video.dispatchEvent(down);
    expect(socket.sent.filter((value) => value instanceof ArrayBuffer)).toHaveLength(0);
    expect(control).toHaveBeenCalledWith(false, 'operator');
    viewer.destroy();
  });

  it('remaps synchronized touch coordinates to authorized target dimensions', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const source = setup();
    const target = setup();
    Object.defineProperty(target.video, 'videoWidth', { value: 360, configurable: true });
    Object.defineProperty(target.video, 'videoHeight', { value: 640, configurable: true });
    await play(source.viewer);
    await play(target.viewer);
    const targetAcquire = target.viewer.acquire();
    const lease = sockets[2];
    lease.open();
    await Promise.resolve();
    lease.message(JSON.stringify({ type: 'control_lock', ok: true }));
    await targetAcquire;
    const sourceAcquire = source.viewer.acquire();
    sockets[3].open();
    await Promise.resolve();
    sockets[3].message(JSON.stringify({ type: 'control_lock', ok: true }));
    await sourceAcquire;
    setTargets(() => [source.viewer, target.viewer]);
    const packet = new ArrayBuffer(32);
    const view = new DataView(packet);
    view.setUint8(0, 2);
    view.setUint8(1, 0);
    view.setInt32(10, 719);
    view.setInt32(14, 1279);
    view.setUint16(18, 720);
    view.setUint16(20, 1280);
    source.viewer.send(packet);
    const targetData = lease.sent.find((value) => value instanceof ArrayBuffer) as ArrayBuffer;
    expect(new DataView(targetData).getInt32(10)).toBe(359);
    expect(new DataView(targetData).getInt32(14)).toBe(639);
    const count = lease.sent.length;
    setTargets(() => [target.viewer]);
    source.viewer.key(3);
    expect(lease.sent).toHaveLength(count);
    source.viewer.destroy();
    target.viewer.destroy();
  });
});

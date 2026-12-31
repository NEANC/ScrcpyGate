import { afterEach, expect, it, vi } from 'vitest';
import { decodeHealth, inboundVideo, openReceiver } from '../../src/media/rtc';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Build cumulative receiver samples at deterministic intervals.
function sample(i: number, frames = i, decoded = 0, bytes = i * 4096) {
  return {
    timestamp: 1000 * i,
    id: 'video',
    ssrc: 1,
    bytesReceived: bytes,
    framesReceived: frames,
    framesDecoded: decoded,
    packetsReceived: i * 4,
    packetsLost: 0,
    type: 'inbound-rtp',
    kind: 'video',
  };
}

it('distinguishes a stalled decoder from still content, short bursts and clock changes', () => {
  const observe = decodeHealth();
  expect(observe(sample(0))).toBeUndefined();
  for (let i = 1; i < 10; i++) expect(observe(sample(i, 0, 0, 0))?.stalled).toBe(false);
  expect(observe(sample(10))?.stalled).toBe(false);
  expect(observe(sample(11))?.stalled).toBe(false);
  expect(observe(sample(12))?.stalled).toBe(true);
  expect(observe(sample(13, 13, 1))?.stalled).toBe(false);
  expect(observe(sample(20))).toBeUndefined();
  expect(observe({ ...sample(21), ssrc: 2 })).toBeUndefined();
  expect(observe(sample(1))).toBeUndefined();
});

it('treats only repeated sparse complete frames as evidence of a persistent stall', () => {
  const observe = decodeHealth();
  let stuck = false;
  for (let i = 0; i <= 20; i++) stuck = observe(sample(i, Math.floor(i / 5), 0, i * 30))?.stalled ?? false;
  expect(stuck).toBe(true);
});

it('selects matching video among multiple receiver records and reports deltas', () => {
  const values = [
    { ...sample(1), kind: 'audio' },
    { ...sample(2), mid: 'v2' },
    { ...sample(3), mid: 'v3' },
  ];
  const report = new Map(values.map((v, i) => [i, v])) as unknown as RTCStatsReport;
  expect(inboundVideo(report, 'v2')?.timestamp).toBe(2000);
  expect(inboundVideo(report, 'missing')).toBeUndefined();
  const observe = decodeHealth();
  observe(sample(1));
  expect(observe({ ...sample(2), packetsLost: 2 })).toMatchObject({ received: 4, lost: 2, kbps: 33 });
});

it('measures actual receiver stages over the same interval without inventing missing metrics', () => {
  const observe = decodeHealth();
  observe({ ...sample(1), framesRendered: 5, totalDecodeTime: 0.1, jitterBufferDelay: 1, jitterBufferEmittedCount: 60 });
  expect(observe({
    ...sample(3, 61, 50), framesRendered: 45, totalDecodeTime: 0.2, jitterBufferDelay: 1.6,
    jitterBufferEmittedCount: 120, packetsLost: 2,
  })).toMatchObject({ rxFps: 30, decodeFps: 25, presentFps: 20, decodeMs: 2, bufferMs: 10, backlogMs: 10, lossPct: 20 });
  const idle = observe(sample(4, 61, 50));
  expect(idle?.rxFps).toBe(0);
  expect(idle?.decodeMs).toBeUndefined();
  expect(idle?.presentFps).toBeUndefined();
  expect(idle?.bufferMs).toBeUndefined();
  expect(idle?.backlogMs).toBeUndefined();
});

it('normalizes jitter and sends only the latest NACK delta once per interval', async () => {
  vi.useFakeTimers();
  let i = 0;
  let pc!: Peer;
  class Peer {
    connectionState = 'connected';
    ontrack = vi.fn();
    constructor() { pc = this; }
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createOffer = () => new Promise(() => {});
    close = vi.fn();
    getStats = async () => {
      const n = ++i;
      return new Map([['v', {
        ...sample(n, n, n), ssrc: n < 4 ? 1 : 2, jitter: n === 2 ? 0.03125 : undefined,
        nackCount: [0, 50, 53, 1, 90][n],
      }]]);
    };
  }
  vi.stubGlobal('RTCRtpReceiver', {
    getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1' }] }),
  });
  vi.stubGlobal('RTCPeerConnection', Peer);
  const video = document.createElement('video');
  video.play = vi.fn().mockResolvedValue(undefined);
  Object.defineProperties(video, {
    videoWidth: { value: 320 }, videoHeight: { value: 180 }, readyState: { value: 2 },
  });
  const hooks = { send: vi.fn(), fallback: vi.fn(), show: vi.fn(), stats: vi.fn(), suspend: vi.fn() };
  const session = openReceiver(video, hooks)!;
  pc.ontrack({ track: { kind: 'video' }, streams: [{}] });
  video.dispatchEvent(new Event('loadeddata'));
  await vi.advanceTimersByTimeAsync(1150);
  expect(hooks.stats).toHaveBeenCalledWith(expect.objectContaining({ jitterMs: 31.25 }));
  // Each media value in the gateway's rate_ack schema is an integer.
  expect(session.feedback()).toMatchObject({ received: 4, lost: 0, jitterMs: 31, nack: 3 });
  expect(session.feedback()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.parse(JSON.stringify(session.feedback()))).toEqual({ received: 4, lost: 0 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(session.feedback()).toBeUndefined();
  session.close();
});

it.each(['late', 'ready', 'timeout'])('preserves the decoder reason when native RTC is %s', async (native) => {
  vi.useFakeTimers();
  const target = { transform: null as unknown };
  let worker!: EncodedWorker;
  class EncodedWorker {
    onerror = vi.fn();
    terminate = vi.fn();
    constructor() { worker = this; }
  }
  let pc!: Peer;
  class Peer {
    connectionState = 'connected';
    ontrack = vi.fn();
    constructor() { pc = this; }
    addTransceiver = () => ({ setCodecPreferences: vi.fn(), receiver: target });
    createOffer = vi.fn(() => new Promise(() => {}));
    close = vi.fn();
  }
  vi.stubGlobal('Worker', EncodedWorker);
  vi.stubGlobal('RTCRtpScriptTransform', class {});
  vi.stubGlobal('RTCRtpReceiver', {
    getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1' }] }),
  });
  vi.stubGlobal('RTCPeerConnection', Peer);
  const video = document.createElement('video');
  video.play = vi.fn().mockResolvedValue(undefined);
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(null);
  const hooks = { canvas, send: vi.fn(), fallback: vi.fn(), show: vi.fn(), stats: vi.fn(), suspend: vi.fn() };
  const session = openReceiver(video, hooks)!;
  // The receive-only transceiver exists before the SDP offer or the track event.
  expect(target.transform).toBeInstanceOf(RTCRtpScriptTransform);
  pc.ontrack({ track: { kind: 'video' }, receiver: target, streams: [{}] });
  expect(hooks.show).not.toHaveBeenCalled();
  if (native !== 'ready') worker.onerror(new Event('error'));
  if (native !== 'timeout') {
    Object.defineProperties(video, {
      videoWidth: { value: 640 }, videoHeight: { value: 360 }, readyState: { value: 2 },
    });
    video.dispatchEvent(new Event('loadeddata'));
    await vi.advanceTimersByTimeAsync(150);
    if (native === 'ready') {
      expect(hooks.show).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3500);
    }
    expect(hooks.show).toHaveBeenCalledWith(undefined);
    expect(hooks.fallback).not.toHaveBeenCalled();
  } else {
    await vi.advanceTimersByTimeAsync(6000);
    expect(hooks.fallback).toHaveBeenCalledWith('startup_timeout');
  }
  expect(target.transform).toBeNull();
  expect(session.decoderFallback).toBe(native === 'ready' ? 'first_frame_timeout' : 'transform');
  expect(pc.createOffer).toHaveBeenCalledOnce();
  session.close();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('declines unsupported H.264 before opening any peer', () => {
  vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: [] }) });
  const peer = vi.fn();
  vi.stubGlobal('RTCPeerConnection', peer);
  const decline = vi.fn();
  openReceiver(document.createElement('video'), { suspend: vi.fn(), send: vi.fn(), fallback: decline, show: vi.fn(), stats: vi.fn() });
  expect(decline).toHaveBeenCalled();
  expect(peer).not.toHaveBeenCalled();
});

it.each(['timeout', 'recovered', 'failed', 'before-show', 'late-frame', 'early-frame'])('bounds recovery from the disconnect event (%s)', async (scenario) => {
  vi.useFakeTimers();
  let pc!: Peer;
  class Peer {
    connectionState = 'connected';
    onconnectionstatechange = vi.fn();
    ontrack = vi.fn();
    constructor() { pc = this; }
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createOffer = vi.fn(() => new Promise(() => {}));
    close = vi.fn();
  }
  vi.stubGlobal('RTCRtpReceiver', {
    getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1' }] }),
  });
  vi.stubGlobal('RTCPeerConnection', Peer);
  const video = document.createElement('video');
  video.play = vi.fn().mockResolvedValue(undefined);
  let present!: VideoFrameRequestCallback;
  video.requestVideoFrameCallback = (fn) => { present = fn; return 1; };
  Object.defineProperties(video, {
    videoWidth: { value: 1280 }, videoHeight: { value: 720 }, readyState: { value: 2 },
  });
  const hooks = { send: vi.fn(), fallback: vi.fn(), show: vi.fn(), stats: vi.fn(), suspend: vi.fn() };
  const session = openReceiver(video, hooks)!;
  pc.ontrack({ track: { kind: 'video', muted: true }, streams: [{}] });
  if (scenario === 'before-show') {
    video.dispatchEvent(new Event('loadeddata'));
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    await vi.advanceTimersByTimeAsync(150);
    expect(hooks.show).not.toHaveBeenCalled();
    session.close();
    return;
  }
  if (scenario === 'early-frame') pc.connectionState = 'connecting';
  present(0, {} as VideoFrameCallbackMetadata);
  if (scenario === 'early-frame') {
    expect(hooks.show).not.toHaveBeenCalled();
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    expect(hooks.show).toHaveBeenCalledOnce();
    session.close();
    return;
  }
  await vi.advanceTimersByTimeAsync(12500);
  expect(hooks.suspend).not.toHaveBeenCalled();
  pc.connectionState = scenario === 'failed' ? 'failed' : 'disconnected';
  pc.onconnectionstatechange();
  expect(hooks.suspend).toHaveBeenCalledOnce();
  if (scenario === 'failed') expect(hooks.fallback).toHaveBeenCalledOnce();
  else if (scenario === 'late-frame') {
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    const late = present;
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    late(1, {} as VideoFrameCallbackMetadata);
    expect(hooks.show).toHaveBeenCalledOnce();
    present(2, {} as VideoFrameCallbackMetadata);
    expect(hooks.show).toHaveBeenCalledTimes(2);
  } else if (scenario === 'recovered') {
    pc.connectionState = 'connected';
    pc.onconnectionstatechange();
    expect(hooks.show).toHaveBeenCalledOnce();
    present(1, {} as VideoFrameCallbackMetadata);
    await vi.advanceTimersByTimeAsync(3000);
    expect(hooks.show).toHaveBeenCalledTimes(2);
    expect(hooks.fallback).not.toHaveBeenCalled();
  } else {
    await vi.advanceTimersByTimeAsync(450);
    expect(pc.createOffer).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1500);
    expect(hooks.fallback).toHaveBeenCalledOnce();
  }
  session.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the one decoded frame on the very same element until shutdown', async () => {
  vi.useFakeTimers();
  let pc!: { ontrack: (event: unknown) => void };
  vi.stubGlobal('RTCRtpReceiver', {
    getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1' }] }),
  });
  vi.stubGlobal('RTCPeerConnection', class {
    connectionState = 'connected';
    ontrack = vi.fn();
    constructor() { pc = this; }
    addTransceiver = () => ({ setCodecPreferences: vi.fn() });
    createOffer = () => new Promise(() => {});
    close = vi.fn();
  });
  const video = document.createElement('video');
  video.play = vi.fn().mockResolvedValue(undefined);
  const stream = {};
  const show = vi.fn(), fallback = vi.fn();
  const session = openReceiver(video, { suspend: vi.fn(), send: vi.fn(), fallback, show, stats: vi.fn() });
  pc.ontrack({ track: { kind: 'video' }, streams: [stream] });
  expect(video.srcObject).toBe(stream);
  Object.defineProperties(video, {
    videoWidth: { value: 1280 }, videoHeight: { value: 720 }, readyState: { value: 2 },
  });
  video.dispatchEvent(new Event('loadeddata'));
  await vi.advanceTimersByTimeAsync(7000);
  expect(show).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
  expect(video.srcObject).toBe(stream);
  session!.close();
  expect(video.srcObject).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('tears down an outstanding offer so its late answer cannot replace a new stream', async () => {
  vi.useFakeTimers();
  let resolve!: (value: RTCSessionDescriptionInit) => void;
  const setLocalDescription = vi.fn(),
    close = vi.fn(),
    send = vi.fn(),
    fallback = vi.fn();
  vi.stubGlobal('RTCRtpReceiver', {
    getCapabilities: () => ({ codecs: [{ mimeType: 'video/H264', sdpFmtpLine: 'packetization-mode=1' }] }),
  });
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      addTransceiver = () => ({ setCodecPreferences: vi.fn() });
      createOffer = () => new Promise<RTCSessionDescriptionInit>((r) => (resolve = r));
      setLocalDescription = setLocalDescription;
      close = close;
    },
  );
  const session = openReceiver(document.createElement('video'), { suspend: vi.fn(), send, fallback, show: vi.fn(), stats: vi.fn() });
  session!.close();
  resolve({ type: 'offer', sdp: 'old' });
  await vi.advanceTimersByTimeAsync(10000);
  expect(close).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
  expect(setLocalDescription).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

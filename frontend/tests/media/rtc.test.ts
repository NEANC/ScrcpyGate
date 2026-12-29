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

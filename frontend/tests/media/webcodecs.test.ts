import { afterEach, expect, it, vi } from 'vitest';
import { openDecoder } from '../../src/media/webcodecs';
import type { RawPacket } from '../../src/media/raw-v2';

// Include the Annex B configuration bytes before the first IDR.
function packet(sequence: number, keyframe = true): RawPacket {
  return {
    sequence, keyframe, publishedMs: 1000 + sequence * 33, configGeneration: 1, discontinuity: false,
    width: 320, height: 180, containsConfig: keyframe,
    payload: keyframe ? Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e, 0, 0, 1, 0x68, 1, 0, 0, 1, 0x65, 1)
      : Uint8Array.of(0, 0, 1, 0x41, 1),
  };
}

// Hold outputs so that shutdown, late callbacks and slow first frames are deterministic.
function setup(supported = true) {
  vi.useFakeTimers();
  const canvas = document.createElement('canvas');
  const drawImage = vi.fn(), onDraw = vi.fn(), fallback = vi.fn(), reset = vi.fn();
  Object.defineProperty(canvas, 'getContext', { value: vi.fn(() => ({ drawImage })) });
  const configurations: VideoDecoderConfig[] = [];
  const chunks: EncodedVideoChunkInit[] = [];
  const callbacks: VideoDecoderInit[] = [];
  vi.stubGlobal('EncodedVideoChunk', class { constructor(input: EncodedVideoChunkInit) { chunks.push(input); } });
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported(config: VideoDecoderConfig) {
      configurations.push(config);
      return { supported };
    }
    constructor(init: VideoDecoderInit) { callbacks.push(init); }
    configure = vi.fn();
    decode = vi.fn();
    close = vi.fn();
    decodeQueueSize = 0;
  });
  const suspend = vi.fn();
  const player = openDecoder(canvas, onDraw, fallback, reset, suspend);
  return { player, canvas, drawImage, onDraw, fallback, reset, suspend, configurations, chunks, callbacks };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps a large configured keyframe and the next delta while checking support', async () => {
  const { player, chunks, reset } = setup();
  const first = packet(1);
  const payload = new Uint8Array(4_194_305);
  payload.set(first.payload);
  player.feed({ ...first, payload });
  player.feed(packet(2, false));
  await vi.advanceTimersByTimeAsync(1);
  expect(reset).not.toHaveBeenCalled();
  expect(chunks.map((c) => c.type)).toEqual(['key', 'delta']);
  expect(chunks[0].data).toBe(payload);
  player.close();
});

it('falls back if fresh keyframe chains repeatedly expire during the support check', async () => {
  const { player, reset, fallback } = setup();
  vi.spyOn(VideoDecoder, 'isConfigSupported').mockImplementation(async (config) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return { supported: true, config };
  });
  for (const sequence of [1, 3]) {
    player.feed(packet(sequence));
    player.feed(packet(sequence + 1, false));
    await vi.advanceTimersByTimeAsync(401);
  }
  expect(fallback).toHaveBeenCalledOnce();
  expect(reset).toHaveBeenCalledOnce();
  player.close();
});

it('decodes a continuous Annex B chain and closes even late frames', async () => {
  const { player, canvas, drawImage, onDraw, suspend, configurations, chunks, callbacks } = setup();
  player.feed(packet(1));
  player.feed(packet(2, false));
  await vi.advanceTimersByTimeAsync(1);
  expect(configurations[0]).toMatchObject({ codec: 'avc1.42c01e', optimizeForLatency: true, hardwareAcceleration: 'no-preference' });
  expect(chunks.map((c) => [c.type, c.timestamp])).toEqual([['key', 0], ['delta', 33000]]);
  const frame = { displayWidth: 320, displayHeight: 180, timestamp: 0, close: vi.fn() } as unknown as VideoFrame;
  callbacks[0].output(frame);
  expect(player.sample(1000)).toEqual({ decodeFps: 1, presentFps: 1, decodeMs: 1, backlogMs: 33 });
  expect(player.sample(1000).decodeMs).toBeUndefined();
  expect([canvas.width, canvas.height]).toEqual([320, 180]);
  expect(frame.close).toHaveBeenCalledOnce();
  player.feed({ ...packet(3), configGeneration: 2 });
  expect(player.totals().backlogMs).toBeUndefined();
  expect(suspend).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(configurations).toHaveLength(2);
  player.close();
  const late = { close: vi.fn() } as unknown as VideoFrame;
  callbacks[1].output(late);
  expect(late.close).toHaveBeenCalledOnce();
  expect(onDraw).toHaveBeenCalledOnce();
  expect(drawImage).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([false, true])('tries software only once when support is %s and no frame appears', async (supported) => {
  const { player, fallback, configurations } = setup(supported);
  player.feed(packet(1));
  await vi.advanceTimersByTimeAsync(4100);
  expect(configurations.map((c) => c.hardwareAcceleration)).toEqual(['no-preference', 'prefer-software']);
  expect(fallback).toHaveBeenCalledOnce();
  expect(fallback.mock.calls[0][1]).toEqual([packet(1)]);
  player.close();
});

it('draws the first output immediately and closes superseded and cancelled frames exactly once', async () => {
  const { player, canvas, callbacks, drawImage } = setup();
  player.feed(packet(1));
  await vi.advanceTimersByTimeAsync(1);
  const frames = [0, 1, 2, 3].map(timestamp => ({
    timestamp, displayWidth: 320, displayHeight: 180, close: vi.fn(),
  } as unknown as VideoFrame));
  const { output } = callbacks[0];
  output(frames[0]);
  expect(drawImage).toHaveBeenCalledOnce();
  output(frames[1]);
  output(frames[2]);
  expect(drawImage).toHaveBeenCalledOnce();
  expect(frames[1].close).toHaveBeenCalledOnce();
  await vi.advanceTimersToNextFrame();
  expect(drawImage).toHaveBeenLastCalledWith(frames[2], 0, 0);
  expect(player.sample(1000)).toMatchObject({ decodeFps: 3, presentFps: 2 });
  output(frames[3]);
  player.close();
  await vi.advanceTimersByTimeAsync(80);
  for (const frame of frames) expect(frame.close).toHaveBeenCalledOnce();
  expect(drawImage).toHaveBeenCalledTimes(2);
  expect(canvas.getContext).toHaveBeenCalledWith('2d', { alpha: false, desynchronized: true });
  expect(vi.getTimerCount()).toBe(0);
});

it('ignores an outstanding support probe after RTC takes over', async () => {
  const { player, fallback, callbacks } = setup();
  player.feed(packet(1));
  player.close();
  await vi.advanceTimersByTimeAsync(5000);
  expect(callbacks).toHaveLength(0);
  expect(fallback).not.toHaveBeenCalled();
});

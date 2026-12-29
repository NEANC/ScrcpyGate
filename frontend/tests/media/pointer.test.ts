import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Viewer } from '../../src/media';
import { attachPointer, remapInput } from '../../src/media/pointer';

function createViewer(
  owned = true,
): Viewer & { packets: ArrayBuffer[]; setOwned(value: boolean): void; key: ReturnType<typeof vi.fn> } {
  let authorized = owned;
  const packets: ArrayBuffer[] = [];
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    destroy: vi.fn(),
    acquire: vi.fn(async () => true),
    release: vi.fn(),
    send: vi.fn((packet: ArrayBuffer) => {
      packets.push(packet);
      return true;
    }),
    setRotation: vi.fn(),
    key: vi.fn((_code: number) => {}),
    text: vi.fn(),
    get owned() {
      return authorized;
    },
    get protocol() {
      return 'test';
    },
    setOwned(value: boolean) {
      authorized = value;
    },
    packets,
  };
}

function setup(
  options: {
    width?: number;
    height?: number;
    owned?: boolean;
    rect?: { left: number; top: number; width: number; height: number };
    objectFit?: string;
  } = {},
) {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: options.width ?? 720 },
    videoHeight: { configurable: true, value: options.height ?? 1280 },
  });
  const rect = options.rect ?? { left: 0, top: 0, width: 720, height: 1280 };
  video.getBoundingClientRect = () => ({
    ...rect,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    x: rect.left,
    y: rect.top,
    toJSON() {},
  });
  video.style.objectFit = options.objectFit ?? 'contain';
  document.body.append(video);
  const viewer = createViewer(options.owned);
  const cleanup = attachPointer(video, viewer, 'test/device', () => 0);
  return { video, viewer, cleanup };
}

function event(type: string, values: Record<string, unknown> = {}, cancelable = true): Event {
  const result = new Event(type, { bubbles: true, cancelable });
  Object.assign(result, values);
  return result;
}

function packets(viewer: ReturnType<typeof createViewer>, type: number): ArrayBuffer[] {
  return viewer.packets.filter((packet) => new DataView(packet).getUint8(0) === type);
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('pointer input', () => {
  it.each([0, 90, 180, 270])('maps the current screen exactly once at %i degrees', (angle) => {
    const canvas = document.createElement('canvas');
    canvas.width = 720;
    canvas.height = 1280;
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500);
    const viewer = createViewer();
    const cleanup = attachPointer(canvas, viewer, 'test', () => angle);
    for (const pos of [1, 250]) {
      for (const action of ['pointerdown', 'pointerup'])
        canvas.dispatchEvent(event(action, { pointerId: 1, clientX: pos, clientY: pos }));
    }
    cleanup();
    const touches = packets(viewer, 2);
    expect(touches.map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    expect(new DataView(touches[0]).getInt32(10)).toBe(360);
    expect(new DataView(touches[0]).getInt32(14)).toBe(640);
  });

  it('tracks multiple touch pointers independently and releases them on cleanup', () => {
    const { video, viewer, cleanup } = setup();
    video.dispatchEvent(
      event('pointerdown', { pointerType: 'touch', pointerId: 3, button: 0, clientX: 120, clientY: 240 }),
    );
    video.dispatchEvent(
      event('pointerdown', { pointerType: 'touch', pointerId: 4, button: 0, clientX: 360, clientY: 640 }),
    );
    video.dispatchEvent(
      event('pointermove', { pointerType: 'touch', pointerId: 3, buttons: 1, clientX: 240, clientY: 480 }),
    );
    expect(
      packets(viewer, 2).map((packet) => [new DataView(packet).getUint8(1), new DataView(packet).getUint32(6)]),
    ).toEqual([
      [0, 3],
      [0, 4],
      [2, 3],
    ]);
    cleanup();
    expect(
      packets(viewer, 2)
        .slice(-2)
        .map((packet) => [new DataView(packet).getUint8(1), new DataView(packet).getUint32(6)]),
    ).toEqual([
      [1, 3],
      [1, 4],
    ]);
  });

  it('maps left, right, and middle mouse buttons to their device protocols', () => {
    const { video, viewer, cleanup } = setup();
    video.dispatchEvent(
      event('pointerdown', {
        pointerType: 'mouse',
        pointerId: 1,
        button: 0,
        buttons: 1,
        clientX: 100,
        clientY: 200,
      }),
    );
    video.dispatchEvent(
      event('pointerup', {
        pointerType: 'mouse',
        pointerId: 1,
        button: 0,
        buttons: 0,
        clientX: 100,
        clientY: 200,
      }),
    );
    video.dispatchEvent(
      event('pointerdown', {
        pointerType: 'mouse',
        pointerId: 1,
        button: 2,
        buttons: 2,
        clientX: 100,
        clientY: 200,
      }),
    );
    video.dispatchEvent(
      event('pointerup', {
        pointerType: 'mouse',
        pointerId: 1,
        button: 2,
        buttons: 0,
        clientX: 100,
        clientY: 200,
      }),
    );
    video.dispatchEvent(
      event('pointerdown', {
        pointerType: 'mouse',
        pointerId: 1,
        button: 1,
        buttons: 4,
        clientX: 100,
        clientY: 200,
      }),
    );
    video.dispatchEvent(
      event('pointerup', {
        pointerType: 'mouse',
        pointerId: 1,
        button: 1,
        buttons: 0,
        clientX: 100,
        clientY: 200,
      }),
    );
    expect(packets(viewer, 2).map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    expect(packets(viewer, 4).map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    expect(
      packets(viewer, 0).map((packet) => [new DataView(packet).getUint8(1), new DataView(packet).getInt32(2)]),
    ).toEqual([
      [0, 3],
      [1, 3],
    ]);
    cleanup();
  });

  it('ignores pointer packets while the viewer is not authorized', () => {
    const { video, viewer, cleanup } = setup({ owned: false });
    video.dispatchEvent(
      event('pointerdown', { pointerType: 'touch', pointerId: 9, button: 0, clientX: 120, clientY: 240 }),
    );
    expect(viewer.packets).toHaveLength(0);
    cleanup();
  });

  it('releases active contacts when the document loses visibility', () => {
    const { video, viewer, cleanup } = setup();
    video.dispatchEvent(
      event('pointerdown', { pointerType: 'touch', pointerId: 7, button: 0, clientX: 120, clientY: 240 }),
    );
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(packets(viewer, 2).map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    cleanup();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  it('releases left, right, and middle mouse state when the window blurs', () => {
    const { video, viewer, cleanup } = setup();
    for (const button of [0, 2, 1]) {
      video.dispatchEvent(
        event('pointerdown', {
          pointerType: 'mouse',
          pointerId: 1,
          button,
          buttons: 1 << button,
          clientX: 120,
          clientY: 240,
        }),
      );
    }
    window.dispatchEvent(new Event('blur'));
    expect(packets(viewer, 2).map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    expect(packets(viewer, 4).map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    expect(packets(viewer, 0).map((packet) => new DataView(packet).getUint8(1))).toEqual([0, 1]);
    cleanup();
  });

  it('does not inject points in letterbox bars and maps contained video coordinates', () => {
    const { video, viewer, cleanup } = setup({
      width: 1280,
      height: 720,
      rect: { left: 0, top: 0, width: 720, height: 720 },
    });
    video.dispatchEvent(
      event('pointerdown', { pointerType: 'touch', pointerId: 1, button: 0, clientX: 360, clientY: 10 }),
    );
    video.dispatchEvent(
      event('pointerdown', { pointerType: 'touch', pointerId: 2, button: 0, clientX: 360, clientY: 360 }),
    );
    expect(packets(viewer, 2)).toHaveLength(1);
    expect(new DataView(packets(viewer, 2)[0]).getInt32(10)).toBe(640);
    cleanup();
  });

  it('maps touch coordinates through all four supported rotations', () => {
    const video = document.createElement('video');
    Object.defineProperties(video, {
      videoWidth: { configurable: true, value: 720 },
      videoHeight: { configurable: true, value: 1280 },
    });
    video.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1280,
      bottom: 720,
      width: 1280,
      height: 720,
      toJSON() {},
    });
    document.body.append(video);
    const viewer = createViewer();
    let rotation = 0;
    const cleanup = attachPointer(video, viewer, 'device', () => rotation);
    const point = (x: number, y: number, r: number) => {
      rotation = r;
      video.dispatchEvent(
        event('pointerdown', { pointerType: 'touch', pointerId: r + 10, button: 0, clientX: x, clientY: y }),
      );
      const sent = packets(viewer, 2).at(-1)!;
      const view = new DataView(sent);
      return [view.getInt32(10), view.getInt32(14)];
    };
    expect(point(800, 360, 0)).toEqual([644, 640]);
    expect(point(800, 360, 90)).toEqual([360, 480]);
    expect(point(800, 360, -90)).toEqual([360, 799]);
    expect(point(800, 360, 180)).toEqual([75, 640]);
    cleanup();
  });

  it('queries wheel mode once per interval and emits native rotated scroll packets', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ touch: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { video, viewer, cleanup } = setup();
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 400, deltaMode: 0 });
    video.dispatchEvent(wheel);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/devices/test%2Fdevice/wheel-mode');
    expect(packets(viewer, 3)).toHaveLength(1);
    expect(new DataView(packets(viewer, 3)[0]).getInt16(15)).toBe(-20480);
    cleanup();
  });

  it('uses a touch drag for devices whose active app consumes vertical wheel input', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ touch: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { video, viewer, cleanup } = setup();
    video.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 360, clientY: 640, deltaY: 400 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(packets(viewer, 2).map((packet) => new DataView(packet).getUint8(1))).toContain(0);
    cleanup();
    expect(new DataView(packets(viewer, 2).at(-1)!).getUint8(1)).toBe(1);
  });

  it('rotates native wheel deltas in all four display orientations', () => {
    const video = document.createElement('video');
    Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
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
    document.body.append(video);
    const viewer = createViewer();
    let angle = 0;
    const cleanup = attachPointer(video, viewer, 'device', () => angle);
    const values: number[] = [];
    for (const rotation of [0, 90, -90, 180]) {
      angle = rotation;
      video.dispatchEvent(
        new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 360, clientY: 640, deltaX: 400 }),
      );
      const packet = packets(viewer, 3).at(-1)!;
      values.push(new DataView(packet).getInt16(rotation === 90 || rotation === -90 ? 15 : 13));
    }
    expect(values).toEqual([20480, 20480, -20480, -20480]);
    cleanup();
  });

  it('remaps touch and scroll packets to target dimensions and drops invalid target coordinates', () => {
    const target = document.createElement('video');
    Object.defineProperties(target, {
      videoWidth: { configurable: true, value: 360 },
      videoHeight: { configurable: true, value: 640 },
    });
    const touch = new ArrayBuffer(32);
    const touchView = new DataView(touch);
    touchView.setUint8(0, 2);
    touchView.setInt32(10, 719);
    touchView.setInt32(14, 1279);
    touchView.setUint16(18, 720);
    touchView.setUint16(20, 1280);
    const remappedTouch = remapInput(touch, target)!;
    expect([
      new DataView(remappedTouch).getInt32(10),
      new DataView(remappedTouch).getInt32(14),
      new DataView(remappedTouch).getUint16(18),
      new DataView(remappedTouch).getUint16(20),
    ]).toEqual([359, 639, 360, 640]);
    const scroll = new ArrayBuffer(21);
    const scrollView = new DataView(scroll);
    scrollView.setUint8(0, 3);
    scrollView.setInt32(1, 719);
    scrollView.setInt32(5, 1279);
    scrollView.setUint16(9, 720);
    scrollView.setUint16(11, 1280);
    expect([
      new DataView(remapInput(scroll, target)!).getInt32(1),
      new DataView(remapInput(scroll, target)!).getInt32(5),
    ]).toEqual([359, 639]);
    Object.defineProperty(target, 'videoWidth', { configurable: true, value: 0 });
    expect(remapInput(touch, target)).toBeUndefined();
  });
});

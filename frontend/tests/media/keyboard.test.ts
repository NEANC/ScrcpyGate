import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Viewer } from '../../src/media';
import { attachKeyboard } from '../../src/media/keyboard';

function createViewer(
  owned = true,
): Viewer & { packets: ArrayBuffer[]; setOwned(value: boolean): void; text: ReturnType<typeof vi.fn> } {
  let authorized = owned;
  const packets: ArrayBuffer[] = [];
  const viewer = {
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
    key: vi.fn(),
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
  return viewer;
}

function setup(owned = true): {
  video: HTMLVideoElement;
  viewer: ReturnType<typeof createViewer>;
  cleanup: () => void;
  open: () => void;
} {
  const video = document.createElement('video');
  video.tabIndex = 0;
  document.body.append(video);
  const viewer = createViewer(owned);
  return { video, viewer, ...attachKeyboard(video, viewer) };
}

function keyPacket(packet: ArrayBuffer): { action: number; code: number } {
  const view = new DataView(packet);
  return { action: view.getUint8(1), code: view.getInt32(2) };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('keyboard input', () => {
  it('sends physical keys only while the video is focused and the viewer is authorized', () => {
    const { video, viewer, cleanup } = setup();
    document.body.focus();
    video.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(viewer.packets).toHaveLength(0);

    video.focus();
    viewer.setOwned(false);
    video.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(viewer.packets).toHaveLength(0);

    viewer.setOwned(true);
    video.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(viewer.packets.map(keyPacket)).toEqual([
      { action: 0, code: 67 },
      { action: 1, code: 67 },
    ]);
    cleanup();
  });

  it('does not capture key or paste events from editable controls', () => {
    const { video, viewer, cleanup } = setup();
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    video.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    input.dispatchEvent(paste);
    expect(viewer.packets).toHaveLength(0);
    expect(viewer.text).not.toHaveBeenCalled();
    cleanup();
    video.remove();
  });

  it('sends pasted plain text through Viewer.text and suppresses browser paste', () => {
    const { video, viewer, cleanup } = setup();
    video.focus();
    const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => '你好' } });
    video.dispatchEvent(event);
    expect(viewer.text).toHaveBeenCalledWith('你好');
    expect(event.defaultPrevented).toBe(true);
    cleanup();
  });

  it('ignores IME composition and commits composed text once', () => {
    const { viewer, cleanup } = setup();
    const proxy = document.querySelector('textarea');
    expect(proxy).not.toBeNull();
    proxy!.focus();
    proxy!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    proxy!.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertCompositionText',
        data: 'に',
      }),
    );
    expect(viewer.text).not.toHaveBeenCalled();
    proxy!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語' }));
    proxy!.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertFromComposition',
        data: '日本語',
      }),
    );
    expect(viewer.text).toHaveBeenCalledTimes(1);
    expect(viewer.text).toHaveBeenCalledWith('日本語');
    cleanup();
  });

  it('opens the software keyboard only when requested', () => {
    const { video, cleanup, open } = setup();
    const pointer = new Event('pointerdown') as PointerEvent;
    Object.defineProperty(pointer, 'pointerType', { value: 'touch' });
    video.dispatchEvent(pointer);
    expect(document.activeElement).not.toBe(document.querySelector('textarea'));
    open();
    expect(document.activeElement).toBe(document.querySelector('textarea'));
    cleanup();
  });

  it('releases held modifiers on blur and removes listeners and proxy on cleanup', () => {
    const { video, viewer, cleanup } = setup();
    video.focus();
    video.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
    expect(viewer.packets.map(keyPacket)).toEqual([{ action: 0, code: 59 }]);
    video.blur();
    expect(viewer.packets.map(keyPacket)).toEqual([
      { action: 0, code: 59 },
      { action: 1, code: 59 },
    ]);
    cleanup();
    video.focus();
    video.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(viewer.packets).toHaveLength(2);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('does not send a noncancelable IME commit twice', () => {
    const { viewer, open, cleanup } = setup();
    open();
    const proxy = document.querySelector('textarea')!;
    for (const type of ['beforeinput', 'input'])
      proxy.dispatchEvent(new InputEvent(type, { inputType: 'insertText', data: '測試' }));
    expect(viewer.text).toHaveBeenCalledExactlyOnceWith('測試');
    cleanup();
  });
});

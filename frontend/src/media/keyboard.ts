import type { Viewer } from './index';

const KEYBOARD_SENTINEL = '\u200b';
const EDIT_KEYS: Record<string, number> = {
  Backspace: 67,
  Delete: 112,
  Enter: 66,
  Tab: 61,
  Escape: 111,
  ArrowLeft: 21,
  ArrowRight: 22,
  ArrowUp: 19,
  ArrowDown: 20,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
  Insert: 124,
  Shift: 59,
  Control: 113,
  Alt: 57,
  Meta: 117,
  CapsLock: 115,
};

/** 将聚焦的视频键盘、IME 和粘贴输入限制在当前已授权 Viewer。 */
export function attachKeyboard(video: HTMLVideoElement, viewer: Viewer) {
  const pressed = new Set<number>();
  const proxy = document.createElement('textarea');
  proxy.setAttribute('aria-label', 'IME');
  proxy.setAttribute('autocomplete', 'off');
  proxy.setAttribute('autocorrect', 'off');
  proxy.setAttribute('autocapitalize', 'off');
  proxy.setAttribute('spellcheck', 'false');
  proxy.tabIndex = -1;
  proxy.inputMode = 'text';
  proxy.style.cssText =
    'position:fixed;left:0;top:0;width:1px;height:1px;opacity:.01;border:0;padding:0;margin:0;outline:0;resize:none;overflow:hidden;background:transparent;color:transparent;caret-color:transparent;pointer-events:none';
  document.body.append(proxy);
  resetProxy();

  let composing = false;
  let suppressCompositionInput = false;
  let disposed = false;

  /** 确保移动端输入框保留可编辑内容，且哨兵字符不会发送到设备。 */
  function resetProxy(): void {
    proxy.value = KEYBOARD_SENTINEL + KEYBOARD_SENTINEL;
    try {
      proxy.setSelectionRange(1, 1);
    } catch {
      /* jsdom and older browsers may omit selection support */
    }
  }

  /** 仅在视频或其移动端输入代理实际聚焦时允许发出控制包。 */
  function isActive(): boolean {
    return !disposed && viewer.owned && (document.activeElement === video || document.activeElement === proxy);
  }

  /** 发送 Android 按键按下或释放包。 */
  function sendKey(action: number, code: number): void {
    if (
      disposed ||
      !viewer.owned ||
      (action === 0 && document.activeElement !== video && document.activeElement !== proxy)
    )
      return;
    const packet = new ArrayBuffer(14);
    const view = new DataView(packet);
    view.setUint8(0, 0);
    view.setUint8(1, action);
    view.setInt32(2, code);
    view.setUint32(6, 0);
    view.setUint32(10, 0);
    viewer.send(packet);
  }

  /** 释放当前按下的修饰键和其他键，避免失焦后设备端保留按键状态。 */
  function releasePressed(): void {
    for (const code of pressed) sendKey(1, code);
    pressed.clear();
  }

  /** 解析浏览器物理键事件对应的 Android 键码。 */
  function keyCode(event: KeyboardEvent): number | null {
    if (EDIT_KEYS[event.key] !== undefined) return EDIT_KEYS[event.key];
    if (/^F([1-9]|1[0-2])$/.test(event.key)) return 130 + Number(event.key.slice(1));
    if (/^Key[A-Z]$/.test(event.code)) return 29 + event.code.charCodeAt(3) - 65;
    if (/^Digit[0-9]$/.test(event.code)) return 7 + Number(event.code.slice(5));
    return null;
  }

  /** 忽略输入法组合按键与浏览器粘贴快捷键。 */
  function isImeOrPaste(event: KeyboardEvent): boolean {
    return (
      event.isComposing ||
      event.keyCode === 229 ||
      event.key === 'Process' ||
      ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'v') ||
      (event.shiftKey && event.key === 'Insert')
    );
  }

  // Only focused video elements and IME proxies receive these events.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!isActive()) return;
    if (composing || isImeOrPaste(event)) return;
    const code = keyCode(event);
    if (code !== null && (code === 59 || code === 113 || code === 57 || code === 117 || code === 115)) {
      if (!pressed.has(code)) {
        pressed.add(code);
        sendKey(0, code);
      }
      event.preventDefault();
      return;
    }
    if (
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.metaKey &&
      (!event.altKey || event.getModifierState('AltGraph'))
    ) {
      viewer.text(event.key);
      event.preventDefault();
      return;
    }
    if (code !== null && !pressed.has(code)) {
      sendKey(0, code);
      sendKey(1, code);
      event.preventDefault();
    }
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    if (!isActive() || composing || isImeOrPaste(event)) return;
    const code = keyCode(event);
    if (code !== null && pressed.delete(code)) {
      sendKey(1, code);
      event.preventDefault();
    }
  };

  const onPaste = (event: ClipboardEvent): void => {
    if (!isActive()) return;
    const text = event.clipboardData?.getData('text/plain') || '';
    if (!text) return;
    viewer.text(text);
    event.preventDefault();
  };

  const onBeforeInput = (event: InputEvent): void => {
    if (!isActive()) return;
    if (suppressCompositionInput && event.inputType === 'insertFromComposition') {
      suppressCompositionInput = false;
      if (event.cancelable) event.preventDefault();
      resetProxy();
      return;
    }
    if (composing || event.isComposing || event.inputType === 'insertCompositionText') return;
    if (
      !event.cancelable &&
      event.inputType.startsWith('insert') &&
      event.inputType !== 'insertLineBreak' &&
      event.inputType !== 'insertParagraph'
    )
      return;
    if (
      event.inputType === 'insertText' ||
      event.inputType === 'insertReplacementText' ||
      event.inputType === 'insertFromPaste'
    ) {
      if (event.data) viewer.text(event.data);
      if (event.cancelable) event.preventDefault();
      resetProxy();
      return;
    }
    const code =
      event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph'
        ? 66
        : /^delete(Content|Word|HardLine|SoftLine)Backward$/.test(event.inputType)
          ? 67
          : /^delete(Content|Word|HardLine|SoftLine)Forward$/.test(event.inputType)
            ? 112
            : null;
    if (code !== null) {
      sendKey(0, code);
      sendKey(1, code);
      if (event.cancelable) event.preventDefault();
      resetProxy();
    }
  };

  const onInput = (event: InputEvent): void => {
    if (!isActive() || composing || event.isComposing) return;
    if (suppressCompositionInput && event.inputType === 'insertFromComposition') {
      suppressCompositionInput = false;
      resetProxy();
      return;
    }
    if (event.inputType.startsWith('delete')) return;
    const text = typeof event.data === 'string' ? event.data : proxy.value.replaceAll(KEYBOARD_SENTINEL, '');
    if (text) viewer.text(text);
    resetProxy();
  };

  const onCompositionStart = (): void => {
    if (!isActive()) return;
    composing = true;
    releasePressed();
  };

  const onCompositionEnd = (event: CompositionEvent): void => {
    const wasComposing = composing;
    composing = false;
    if (!wasComposing || !isActive()) {
      resetProxy();
      return;
    }
    if (event.data) viewer.text(event.data);
    suppressCompositionInput = true;
    resetProxy();
  };

  const onBlur = (): void => {
    composing = false;
    suppressCompositionInput = false;
    releasePressed();
  };
  // A gesture on the video controls Android. Opening the IME requires a separate action.
  function open() {
    if (!disposed && viewer.owned) proxy.focus({ preventScroll: true });
  }
  for (const element of [video, proxy] as HTMLElement[]) {
    element.addEventListener('keydown', onKeyDown);
    element.addEventListener('keyup', onKeyUp);
    element.addEventListener('paste', onPaste);
  }
  video.addEventListener('blur', onBlur);
  proxy.addEventListener('beforeinput', onBeforeInput);
  proxy.addEventListener('input', onInput);
  proxy.addEventListener('compositionstart', onCompositionStart);
  proxy.addEventListener('compositionend', onCompositionEnd);
  proxy.addEventListener('blur', onBlur);
  window.addEventListener('blur', onBlur);

  // Release live modifiers before the owning socket closes.
  function cleanup() {
    if (disposed) return;
    releasePressed();
    disposed = true;
    video.removeEventListener('blur', onBlur);
    window.removeEventListener('blur', onBlur);
    proxy.removeEventListener('beforeinput', onBeforeInput);
    proxy.removeEventListener('input', onInput);
    proxy.removeEventListener('compositionstart', onCompositionStart);
    proxy.removeEventListener('compositionend', onCompositionEnd);
    proxy.removeEventListener('blur', onBlur);
    for (const element of [video, proxy] as HTMLElement[]) {
      element.removeEventListener('keydown', onKeyDown);
      element.removeEventListener('keyup', onKeyUp);
      element.removeEventListener('paste', onPaste);
    }
    proxy.remove();
  }
  return { open, cleanup, cancel: onBlur };
}

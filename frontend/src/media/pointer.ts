import type { Viewer } from './index';
import { request } from '../api';

const MOUSE_POINTER_ID = -2;
const MAX_DIMENSION = 0xffff;
const SCROLL_MODE_TTL = 1500;

interface Point {
  x: number;
  y: number;
}
interface PointerState extends Point {
  kind: 'touch' | 'left';
}
interface WheelDrag extends Point {
  axis: 'x' | 'y';
  direction: number;
  remaining: number;
  pressed: boolean;
  timer: number;
}

export type Screen = HTMLVideoElement | HTMLCanvasElement;

/** 统一使用媒体的原始像素尺寸，避免把 CSS 缩放带进触控坐标。 */
export function screenSize(screen: Screen) {
  return screen instanceof HTMLCanvasElement
    ? { width: screen.width, height: screen.height }
    : { width: screen.videoWidth, height: screen.videoHeight };
}

/** 将触控或滚轮坐标包换算到目标视频尺寸，目标尺寸无效时丢弃坐标包。 */
export function remapInput(data: ArrayBuffer, target: Screen): ArrayBuffer | undefined {
  const view = new DataView(data);
  const type = view.getUint8(0);
  const touch = type === 2 && data.byteLength === 32;
  const scroll = type === 3 && data.byteLength === 21;
  if (!touch && !scroll) return data;

  const width = Math.min(MAX_DIMENSION, Math.floor(screenSize(target).width));
  const height = Math.min(MAX_DIMENSION, Math.floor(screenSize(target).height));
  if (width <= 0 || height <= 0) return undefined;

  const xOffset = touch ? 10 : 1;
  const yOffset = touch ? 14 : 5;
  const widthOffset = touch ? 18 : 9;
  const heightOffset = touch ? 20 : 11;
  const sourceWidth = view.getUint16(widthOffset);
  const sourceHeight = view.getUint16(heightOffset);
  if (!sourceWidth || !sourceHeight) return undefined;

  const copy = data.slice(0);
  const output = new DataView(copy);
  const x = Math.max(0, Math.min(sourceWidth - 1, view.getInt32(xOffset)));
  const y = Math.max(0, Math.min(sourceHeight - 1, view.getInt32(yOffset)));
  output.setInt32(xOffset, Math.round((x * (width - 1)) / Math.max(1, sourceWidth - 1)));
  output.setInt32(yOffset, Math.round((y * (height - 1)) / Math.max(1, sourceHeight - 1)));
  output.setUint16(widthOffset, width);
  output.setUint16(heightOffset, height);
  return copy;
}

/** 将当前授权 Viewer 的指针、鼠标和滚轮事件绑定到视频表面。 */
export function attachPointer(video: Screen, viewer: Viewer, deviceId: string, rotation: () => number) {
  const pointers = new Map<number, PointerState>();
  let rightButton = false;
  let middleButton = false;
  let wheelModeUntil = 0;
  let wheelTouch = false;
  let wheelPending: { dx: number; dy: number; point: Point } | null = null;
  let wheelDrag: WheelDrag | null = null;
  let disposed = false;

  /** 仅在控制权仍有效时向 Viewer 发送控制包。 */
  function send(packet: ArrayBuffer): boolean {
    return !disposed && viewer.owned && viewer.send(packet);
  }

  /** 生成 scrcpy 触控包，浏览器触点使用无符号 ID，鼠标使用 -2。 */
  function touchPacket(action: number, point: Point, id: number): ArrayBuffer {
    const width = Math.max(1, Math.min(MAX_DIMENSION, Math.floor(screenSize(video).width)));
    const height = Math.max(1, Math.min(MAX_DIMENSION, Math.floor(screenSize(video).height)));
    const packet = new ArrayBuffer(32);
    const view = new DataView(packet);
    view.setUint8(0, 2);
    view.setUint8(1, action);
    view.setInt32(2, id < 0 ? -1 : 0);
    view.setUint32(6, id >>> 0);
    view.setInt32(10, point.x);
    view.setInt32(14, point.y);
    view.setUint16(18, width);
    view.setUint16(20, height);
    view.setUint16(22, action === 1 ? 0 : 65535);
    return packet;
  }

  /** 生成按键、屏幕动作及滚轮控制包。 */
  function simplePacket(type: number, action: number, code = 0): ArrayBuffer {
    const packet = new ArrayBuffer(type === 0 ? 14 : 2);
    const view = new DataView(packet);
    view.setUint8(0, type);
    view.setUint8(1, action);
    if (type === 0) view.setInt32(2, code);
    return packet;
  }

  /** 将 client 坐标映射到设备画面，处理 contain 黑边和显示旋转。 */
  function mapPoint(clientX: number, clientY: number, clamp: boolean): Point | null {
    const { width, height } = screenSize(video);
    if (width <= 0 || height <= 0) return null;
    const rect = video.getBoundingClientRect();
    const rectWidth = rect.width || rect.right - rect.left;
    const rectHeight = rect.height || rect.bottom - rect.top;
    const angle = normalizeRotation(rotation());
    const elementWidth = angle === 90 || angle === -90 ? rectHeight : rectWidth;
    const elementHeight = angle === 90 || angle === -90 ? rectWidth : rectHeight;
    const fit = window.getComputedStyle?.(video).objectFit || video.style.objectFit || 'contain';
    const deviceAspect = width / height;
    const elementAspect = elementWidth / elementHeight;
    let renderedWidth = elementWidth;
    let renderedHeight = elementHeight;

    if (fit === 'contain' || fit === 'scale-down') {
      if (deviceAspect > elementAspect) renderedHeight = elementWidth / deviceAspect;
      else renderedWidth = elementHeight * deviceAspect;
    } else if (fit === 'cover') {
      if (deviceAspect > elementAspect) renderedWidth = elementHeight * deviceAspect;
      else renderedHeight = elementWidth / deviceAspect;
    }

    const left = (elementWidth - renderedWidth) / 2;
    const top = (elementHeight - renderedHeight) / 2;
    const screenX = clientX - rect.left;
    const screenY = clientY - rect.top;
    let elementX = screenX;
    let elementY = screenY;
    if (angle === 90) {
      elementX = screenY;
      elementY = elementHeight - screenX;
    } else if (angle === -90) {
      elementX = elementWidth - screenY;
      elementY = screenX;
    } else if (angle === 180) {
      elementX = elementWidth - screenX;
      elementY = elementHeight - screenY;
    }

    let ratioX = (elementX - left) / renderedWidth;
    let ratioY = (elementY - top) / renderedHeight;
    if (!clamp && (ratioX < 0 || ratioX > 1 || ratioY < 0 || ratioY > 1)) return null;
    ratioX = Math.max(0, Math.min(1, ratioX));
    ratioY = Math.max(0, Math.min(1, ratioY));
    return { x: Math.round(ratioX * (width - 1)), y: Math.round(ratioY * (height - 1)) };
  }

  /** 发送触控按下、移动或抬起包。 */
  function sendTouch(action: number, point: Point, id: number): boolean {
    return send(touchPacket(action, point, id));
  }

  /** 释放全部触点、鼠标按钮和正在进行的滚轮拖动。 */
  function releaseAll(): void {
    endWheelDrag();
    wheelPending = null;
    for (const [id, point] of pointers) sendTouch(1, point, id);
    pointers.clear();
    if (rightButton) send(simplePacket(4, 1));
    if (middleButton) send(simplePacket(0, 1, 3));
    rightButton = false;
    middleButton = false;
  }

  /** 将旋转后的原生滚轮增量编码为 scrcpy 16 位定点滚动包。 */
  function sendNativeWheel(point: Point, dx: number, dy: number): void {
    const angle = normalizeRotation(rotation());
    if (angle === 90) [dx, dy] = [dy, -dx];
    else if (angle === -90) [dx, dy] = [-dy, dx];
    else if (angle === 180) [dx, dy] = [-dx, -dy];
    const clamp = (value: number) => Math.max(-16, Math.min(16, value));
    if (!dx && !dy) return;
    const packet = new ArrayBuffer(21);
    const view = new DataView(packet);
    view.setUint8(0, 3);
    view.setInt32(1, point.x);
    view.setInt32(5, point.y);
    view.setUint16(9, Math.min(MAX_DIMENSION, Math.max(1, Math.floor(screenSize(video).width))));
    view.setUint16(11, Math.min(MAX_DIMENSION, Math.max(1, Math.floor(screenSize(video).height))));
    view.setInt16(13, fixedScroll(clamp(dx)));
    view.setInt16(15, fixedScroll(clamp(-dy)));
    send(packet);
  }

  /** 将设备滚轮策略查询为触摸拖动、原生滚动或不可用。 */
  async function queryWheelMode(): Promise<boolean | null> {
    try {
      const result = await request<{ touch?: boolean }>(`/api/devices/${encodeURIComponent(deviceId)}/wheel-mode`, {
        timeout: 1200,
      });
      return viewer.owned && result?.touch === true;
    } catch (error) {
      if (!viewer.owned) return null;
      const status = Number((error as { status?: number })?.status);
      return status === 401 || status === 403 || status === 404 ? null : false;
    }
  }

  /** 合并短时间内的纵向滚轮增量，避免重复查询设备前台应用。 */
  function routeVerticalWheel(point: Point, dx: number, dy: number): void {
    if (Date.now() < wheelModeUntil) {
      if (wheelTouch) queueWheelDrag(point, dy);
      else sendNativeWheel(point, dx, dy);
      return;
    }
    if (wheelPending) {
      wheelPending.dx += dx;
      wheelPending.dy += dy;
      wheelPending.point = point;
      return;
    }
    endWheelDrag();
    const pending = (wheelPending = { dx, dy, point });
    void queryWheelMode().then((touch) => {
      if (wheelPending !== pending || disposed || !viewer.owned) return;
      wheelPending = null;
      if (document.hidden || touch === null) return;
      wheelTouch = touch;
      wheelModeUntil = Date.now() + SCROLL_MODE_TTL;
      if (touch) queueWheelDrag(pending.point, pending.dy);
      else sendNativeWheel(pending.point, pending.dx, pending.dy);
    });
  }

  /** 结束滚轮触摸拖动，并在必要时发送触点抬起。 */
  function endWheelDrag(): void {
    wheelPending = null;
    const drag = wheelDrag;
    if (!drag) return;
    wheelDrag = null;
    window.clearTimeout(drag.timer);
    if (drag.pressed) sendTouch(1, drag, MOUSE_POINTER_ID);
  }

  /** 将滚轮增量转换为沿屏幕方向的短触摸拖动。 */
  function queueWheelDrag(point: Point, delta: number): void {
    const angle = normalizeRotation(rotation());
    const axis: 'x' | 'y' = Math.abs(angle) === 90 ? 'x' : 'y';
    const extent = axis === 'x' ? screenSize(video).width : screenSize(video).height;
    const direction = Math.sign(delta) * (angle === -90 || angle === 180 ? 1 : -1);
    if (!Number.isFinite(delta) || extent < 16) return;
    const distance = Math.min(0.38, Math.abs(delta) * 0.065) * extent;
    let drag = wheelDrag;
    if (drag && drag.direction !== direction) {
      endWheelDrag();
      drag = null;
    }
    if (drag) {
      drag.remaining = Math.min(extent * 0.48, drag.remaining + distance);
      return;
    }

    const pad = Math.ceil(extent * 0.03);
    const limit = extent - 1 - pad;
    const room = Math.round(Math.max(0.12 * extent, distance));
    const origin = { ...point };
    origin[axis] =
      direction < 0
        ? Math.max(pad + room, Math.min(limit, point[axis]))
        : Math.min(limit - room, Math.max(pad, point[axis]));
    drag = wheelDrag = { ...origin, axis, direction, remaining: distance, pressed: false, timer: 0 };

    const tick = (): void => {
      if (wheelDrag !== drag || disposed || !viewer.owned) return;
      if (document.hidden || drag.remaining < 0.5) {
        endWheelDrag();
        return;
      }
      if (!drag.pressed) {
        if (drag.remaining < 0.012 * extent) {
          endWheelDrag();
          return;
        }
        drag[axis] = origin[axis];
        if (!sendTouch(0, drag, MOUSE_POINTER_ID) || wheelDrag !== drag) {
          endWheelDrag();
          return;
        }
        drag.pressed = true;
      }
      const boundaryRoom = direction < 0 ? drag[axis] - pad : limit - drag[axis];
      const step = Math.min(Math.round(drag.remaining), Math.ceil(extent * 0.034), boundaryRoom);
      drag[axis] += direction * step;
      drag.remaining -= step;
      if (step && !sendTouch(2, drag, MOUSE_POINTER_ID)) {
        endWheelDrag();
        return;
      }
      if (!step || drag[axis] === pad || drag[axis] === limit) {
        drag.pressed = false;
        sendTouch(1, drag, MOUSE_POINTER_ID);
      }
      if (wheelDrag === drag) drag.timer = window.setTimeout(tick, 16);
    };
    drag.timer = window.setTimeout(tick, 16);
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (!viewer.owned || !video.contains(event.target as Node)) return;
    const point = mapPoint(event.clientX, event.clientY, false);
    if (!point) return;
    if (event.isTrusted) video.setPointerCapture(event.pointerId);
    if (event.pointerType === 'mouse') {
      video.focus({ preventScroll: true });
      endWheelDrag();
      if (event.button === 0 && !pointers.has(MOUSE_POINTER_ID)) {
        pointers.set(MOUSE_POINTER_ID, { ...point, kind: 'left' });
        sendTouch(0, point, MOUSE_POINTER_ID);
      } else if (event.button === 2 && !rightButton) {
        rightButton = true;
        send(simplePacket(4, 0));
      } else if (event.button === 1 && !middleButton) {
        middleButton = true;
        send(simplePacket(0, 0, 3));
      }
      if (event.button >= 0 && event.button <= 2) event.preventDefault();
      return;
    }

    const id = event.pointerId >>> 0;
    if (pointers.has(id) || pointers.size >= 10) return;
    if (pointers.size === 0) endWheelDrag();
    pointers.set(id, { ...point, kind: 'touch' });
    sendTouch(0, point, id);
    event.preventDefault();
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!viewer.owned) return;
    const id = event.pointerType === 'mouse' ? MOUSE_POINTER_ID : event.pointerId >>> 0;
    const state = pointers.get(id);
    if (!state) return;
    if (state.kind === 'left' && !(event.buttons & 1)) {
      pointers.delete(id);
      sendTouch(1, state, id);
      return;
    }
    const point = mapPoint(event.clientX, event.clientY, true);
    if (!point) return;
    pointers.set(id, { ...point, kind: state.kind });
    sendTouch(2, point, id);
    event.preventDefault();
  };

  const onPointerUp = (event: PointerEvent): void => {
    const id = event.pointerType === 'mouse' ? MOUSE_POINTER_ID : event.pointerId >>> 0;
    const state = pointers.get(id);
    if (state && (state.kind === 'touch' || event.button === 0)) {
      const point = mapPoint(event.clientX, event.clientY, true) || state;
      pointers.delete(id);
      sendTouch(1, point, id);
      event.preventDefault();
    }
    if (event.pointerType !== 'mouse') return;
    if (event.button === 2 && rightButton) {
      rightButton = false;
      send(simplePacket(4, 1));
      event.preventDefault();
    } else if (event.button === 1 && middleButton) {
      middleButton = false;
      send(simplePacket(0, 1, 3));
      event.preventDefault();
    }
  };

  const onPointerCancel = (event: PointerEvent): void => {
    const id = event.pointerType === 'mouse' ? MOUSE_POINTER_ID : event.pointerId >>> 0;
    const state = pointers.get(id);
    if (state) {
      pointers.delete(id);
      sendTouch(1, state, id);
    }
    if (event.pointerType === 'mouse') releaseAll();
  };

  const onWheel = (event: WheelEvent): void => {
    if (!viewer.owned || event.ctrlKey || event.metaKey || document.hidden) return;
    if (pointers.size || rightButton || middleButton || event.buttons) return;
    const target = event.target;
    if (
      target instanceof Element &&
      target !== video &&
      target.closest('button,a,input,select,textarea,[contenteditable="true"]')
    )
      return;
    event.preventDefault();
    const point = mapPoint(event.clientX, event.clientY, true);
    if (!point) return;
    const unit =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 1 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 16 : 1 / 40;
    const dx = (Number(event.deltaX) || 0) * unit;
    const dy = (Number(event.deltaY) || 0) * unit;
    if (!event.altKey && dy && Math.abs(dy) >= Math.abs(dx)) routeVerticalWheel(point, dx, dy);
    else {
      endWheelDrag();
      sendNativeWheel(point, dx, dy);
    }
  };

  const onContextMenu = (event: Event): void => {
    event.preventDefault();
  };
  const onFocusLoss = (): void => {
    releaseAll();
  };
  const onVisibilityChange = (): void => {
    if (document.hidden) releaseAll();
  };

  const surface: HTMLElement = video;
  video.style.touchAction = 'none';
  const observer = window.ResizeObserver ? new ResizeObserver(releaseAll) : undefined;
  observer?.observe(video);
  surface.addEventListener('lostpointercapture', onPointerCancel);
  surface.addEventListener('pointerdown', onPointerDown);
  surface.addEventListener('pointermove', onPointerMove);
  surface.addEventListener('pointerup', onPointerUp);
  surface.addEventListener('pointercancel', onPointerCancel);
  window.addEventListener('blur', onFocusLoss);
  document.addEventListener('visibilitychange', onVisibilityChange);
  surface.addEventListener('wheel', onWheel as EventListener, { capture: true, passive: false });
  surface.addEventListener('contextmenu', onContextMenu);

  // Release the old gesture before tearing down its socket.
  function dispose() {
    if (disposed) return;
    observer?.disconnect();
    video.style.touchAction = '';
    surface.removeEventListener('lostpointercapture', onPointerCancel);
    releaseAll();
    disposed = true;
    surface.removeEventListener('pointerdown', onPointerDown);
    surface.removeEventListener('pointermove', onPointerMove);
    surface.removeEventListener('pointerup', onPointerUp);
    surface.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('blur', onFocusLoss);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    surface.removeEventListener('wheel', onWheel as EventListener, true);
    surface.removeEventListener('contextmenu', onContextMenu);
  }
  return Object.assign(dispose, { cancel: releaseAll });
}

/** 归一化支持的四种设备画面旋转角度。 */
function normalizeRotation(value: number): 0 | 90 | -90 | 180 {
  if (value === 90 || value === -270) return 90;
  if (value === -90 || value === 270) return -90;
  if (value === 180 || value === -180) return 180;
  return 0;
}

/** 将 scrcpy 滚轮数值转换为大端有符号 16 位定点值。 */
function fixedScroll(value: number): number {
  return Math.max(-32768, Math.min(32767, Math.trunc((value / 16) * 32768)));
}

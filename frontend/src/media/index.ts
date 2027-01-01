import { isNewerSequence, parseRawPacket, RawStartupQueue, type JMuxerPlayer, type RawPacket } from './raw-v2';
import { openDecoder } from './webcodecs';
import { errorText, nativeClient, t } from '../app';
import { ApiError, request, wsUrl } from '../api';
import { attachPointer, remapInput, type Screen } from './pointer';
import { attachKeyboard } from './keyboard';
import { joinWatch } from './watch';
import { openReceiver, presented } from './rtc';

export type ViewerState = 'starting' | 'playing' | 'retrying' | 'idle' | 'error';
export interface ViewerOptions {
  deviceId: string;
  grid?: boolean;
  fps?: number;
  mountCanvas?: (mount: boolean) => Promise<HTMLCanvasElement | undefined>;
  mountRtc?: (mount: boolean) => Promise<HTMLVideoElement | undefined>;
  rtcCanvas?: () => HTMLCanvasElement | undefined;
  onState: (state: ViewerState, detail?: string) => void;
  onControl: (owned: boolean, owner?: string) => void;
  onNotice: (message: string) => void;
  onStats?: (data: Record<string, unknown>) => void;
  inspecting?: () => boolean;
  onFrame?: () => void;
}
export interface Viewer {
  start(): Promise<void>;
  stop(): Promise<void>;
  destroy(): void;
  acquire(force?: boolean, onlyIfFree?: boolean): Promise<boolean>;
  release(): void;
  send(data: ArrayBuffer): boolean;
  setRotation(degrees: number): void;
  key(code: number): void;
  text(value: string): void;
  keyboard?(): void;
  cancelInput?(): void;
  readonly owned: boolean;
  readonly protocol: string;
  readonly clientId?: string;
}

interface StartResponse {
  ok?: boolean;
  viewer_token?: string;
}
let synchronizedTargets: () => Viewer[] = () => [];
const syncReceivers = new WeakMap<Viewer, (packet: ArrayBuffer) => void>();
const watches = new WeakMap<Viewer, ReturnType<typeof joinWatch>>();

/** 安全页面默认尝试 WebCodecs，显式关闭或无法读取会话设置时使用兼容播放。 */
function nativePlayback() {
  try {
    return window.isSecureContext && typeof VideoDecoder === 'function' && sessionStorage.getItem('sg.webcodecs') !== '0';
  } catch {
    return false;
  }
}

/** 设置触控同步目标，由工作台返回当前已授权的同步组。 */
export function setTargets(targets: () => Viewer[]): void {
  synchronizedTargets = targets;
}

/** 创建管理单个设备视频、控制租约和触控输入的 Viewer。 */
export function createViewer(video: HTMLVideoElement, options: ViewerOptions): Viewer {
  const allowRtc = !options.grid && !(nativeClient() && window.__rdForceRelay === true);
  let videoSocket: WebSocket | null = null;
  let starting: Promise<void> | undefined;
  let sampleAt = 0,
    sampleBytes = 0,
    sampleFrames = 0,
    probe = 0,
    probeAt = 0,
    frameTimeout = 0;
  let controlSocket: WebSocket | null = null;
  let receipts = false, inputToken = 0;
  let input: { sent: number; ack?: boolean; callback?: number; shown?: boolean } | undefined;
  let lastLag: number | undefined, wsLag: number | undefined;
  let player: JMuxerPlayer | null = null;
  let decoder: ReturnType<typeof openDecoder> | undefined;
  let useNative = false;
  let receivedFrames = 0;
  let cadenceToken = 0;
  let nextReset = 0, resetTimer = 0;
  let owned = false;
  let destroyed = false;
  let generation = 0;
  let protocol = 'pending';
  let frameBus = false;
  // INP1 accepts keys, touch and Back. Reject paste, panel commands and
  // native wheel packets before sending locally or to a synchronized viewer.
  function supportsInput(data: ArrayBuffer) {
    if (!frameBus) return true;
    const type = new Uint8Array(data)[0];
    if (type === 2 || type === 4) return true;
    if (type !== 0 || data.byteLength !== 14) return false;
    const view = new DataView(data);
    const code = view.getUint32(2);
    return code > 0 && code <= 304 && view.getBigUint64(6) === 0n;
  }
  let lastSequence: number | null = null;
  let lastGeneration: number | null = null;
  let awaitingKeyframe = true;
  let rotation = 0;
  let viewerToken = '';
  let rtcEpoch = -1;
  let receiver: ReturnType<typeof openReceiver>;
  let rtcActive = false;
  let loaded: (() => void) | undefined;
  let lastRate = 1;
  let frameReported = false;
  let surface: Screen | undefined;
  const syncedDown = new Map<string, ArrayBuffer>();
  let retryTimer = 0;
  let retryCount = 0;
  let controlHeartbeat = 0;
  let nextInputNotice = 0;
  let viewerId = '';
  let pending: Promise<boolean> | null = null;
  let finish: ((ok: boolean) => void) | undefined;
  let keyboard: ReturnType<typeof attachKeyboard> | undefined;
  let clearing = false;
  let pointer: ReturnType<typeof attachPointer> | undefined;
  let clipboardSequence = 0;
  const startup = new RawStartupQueue();
  let playerEpoch = 0;
  let legacyBytes = 0;
  const legacy: ArrayBuffer[] = [];

  /** 在 WebSocket 可写时发送媒体控制数据。 */
  function sendToSocket(socket: WebSocket | null, data: string | ArrayBuffer): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  /** 通过共享 API 客户端发送带会话、CSRF 和设备标识的请求。 */
  function apiRequest<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, { method: 'POST', query: { compact: true }, body });
  }

  /** 清空解码器与视频源，避免会话切换显示上一设备画面。 */
  function disposePlayer(): void {
    lastLag = wsLag = undefined;
    playerEpoch++;
    clearTimeout(resetTimer);
    decoder?.close();
    decoder = undefined;
    if (useNative) void options.mountCanvas?.(false);
    sampleFrames = receivedFrames = sampleBytes = cadenceToken = 0;
    sampleAt = performance.now();
    legacy.length = legacyBytes = 0;
    if (loaded) video.removeEventListener('loadeddata', loaded);
    loaded = undefined;
    startup.clear(player || undefined);
    player?.destroy();
    player = null;
    if (lastRate !== 1) video.playbackRate = lastRate = 1;
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
  }

  /** 限频期间合并为一次延后刷新，静止屏可能不会再主动发帧。 */
  function requestKeyframe() {
    awaitingKeyframe = true;
    clearTimeout(resetTimer);
    const wait = nextReset - performance.now();
    if (wait > 0) {
      resetTimer = window.setTimeout(requestKeyframe, Math.ceil(wait));
      return;
    }
    if (sendToSocket(videoSocket, JSON.stringify({ type: 'player_reset' }))) nextReset = performance.now() + 1000;
  }

  /** 在同一连接内退回兼容播放器，重用仍连续的原始启动帧。 */
  function useMuxer(reason: string, frames: RawPacket[]) {
    suspendInput();
    disposePlayer();
    useNative = false;
    options.onStats?.({ protocol, fallback: reason });
    for (const frame of frames) startup.keep(frame);
    if (!frames.length) requestKeyframe();
    void startMuxer();
  }

  /** WebSocket 播放与 RTC 协商并行，只允许当前播放器激活画面。 */
  async function startPlayback() {
    lastSequence = lastGeneration = null;
    awaitingKeyframe = true;
    if (!useNative) return startMuxer();
    const epoch = ++playerEpoch;
    const canvas = await options.mountCanvas?.(true);
    if (epoch !== playerEpoch) return;
    if (!canvas) return useMuxer('canvas', startup.take());
    decoder = openDecoder(canvas, () => {
      afterInput();
      if (!frameReported) {
        options.onStats?.({ protocol, player: 'webcodecs', width: canvas.width, height: canvas.height });
        reportFrameOnce(canvas);
      }
    }, useMuxer, requestKeyframe, suspendInput);
    const frames = startup.take();
    if (!frames.length && !awaitingKeyframe) requestKeyframe();
    for (const frame of frames) decoder?.feed(frame);
  }

  /** 旧协议逐个发送 NAL，参数集和图像必须保持原顺序。 */
  function feedLegacy(data: ArrayBuffer) {
    if (!player?.mseReady) {
      legacyBytes += data.byteLength;
      if (legacy.length >= 24 || legacyBytes > 4_194_304) {
        videoSocket?.close(4000, 'legacy startup overflow');
        return;
      }
      legacy.push(data);
      return;
    }
    player.feed({
      video: new Uint8Array(data),
      duration: Math.round(1000 / (options.fps || 30)),
      isLastVideoFrameComplete: true,
    });
    if (video.readyState >= 2) reportFrameOnce();
  }

  /** 只为兼容播放加载模块，已经被替换的连接不能重新挂载 MSE。 */
  async function startMuxer() {
    if (player || !videoSocket) return;
    const socket = videoSocket;
    const epoch = ++playerEpoch;
    try {
      const { default: JMuxer } = await import('jmuxer');
      if (epoch !== playerEpoch || socket !== videoSocket || rtcActive) return;
      video.muted = video.autoplay = video.playsInline = true;
      loaded = () => {
        if (epoch === playerEpoch && video.readyState >= 2) reportFrameOnce();
      };
      video.addEventListener('loadeddata', loaded);
      // Flush once MSE opens, including a stream received entirely during import.
      const ready = () => {
        if (epoch !== playerEpoch || !player?.mseReady) return;
        if (protocol === 'legacy-annexb') {
          for (const data of legacy) feedLegacy(data);
          legacy.length = legacyBytes = 0;
        } else if (!startup.flush(player, video)) {
          requestKeyframe();
        } else if (video.readyState >= 2) reportFrameOnce();
      };
      player = new JMuxer({
        node: video, mode: 'video', flushingTime: 0, fps: options.fps || 30,
        videoCodec: 'H264', clearBuffer: true, onReady: ready,
      });
      player.useServerCadence = true;
      options.onStats?.({ protocol, player: 'jmuxer' });
      if (player.mseReady) ready();
    } catch (error) {
      if (epoch !== playerEpoch) return;
      options.onNotice(errorText(error));
      if (!receiver) socket.close(4000, 'player failed');
    }
  }

  // Both the initial handshake and RTC fallback must deliver a playable frame.
  function awaitFrame(socket: WebSocket) {
    clearTimeout(frameTimeout);
    frameTimeout = window.setTimeout(() => {
      if (socket === videoSocket && !frameReported) socket.close(4000, 'frame timeout');
    }, 18000);
  }

  /** 释放接收器和解码节点，后续输入回到 WebSocket 画面。 */
  function closeRtc() {
    lastLag = wsLag = undefined;
    receiver?.close();
    receiver = undefined;
    if (rtcEpoch >= 0) void options.mountRtc?.(false);
    rtcActive = false;
  }

  // Stop the retired receiver before switching to a new epoch or returning to MSE.
  function fallbackRtc(reason: string, notify = true) {
    const wasActive = rtcActive;
    const rtcDecoderFallback = receiver?.decoderFallback;
    if (wasActive) suspendInput();
    closeRtc();
    if (wasActive) void startPlayback();
    options.onStats?.({ protocol, rtcFallback: reason, rtcDecoderFallback });
    if (notify) sendToSocket(videoSocket, JSON.stringify({ type: 'rtc_fallback', rtc_epoch: rtcEpoch, reason }));
  }

  // Keep WS playing until an authenticated receiver has a decoded current frame.
  async function startRtc(epoch: number) {
    if (!allowRtc || protocol !== 'raw-v2' || !videoSocket || !Number.isSafeInteger(epoch) || epoch <= rtcEpoch)
      return;
    if (receiver) fallbackRtc('epoch_changed', false);
    rtcEpoch = epoch;
    const socket = videoSocket;
    const screen = await options.mountRtc?.(true);
    if (!screen || socket !== videoSocket || epoch !== rtcEpoch) return;
    receiver = openReceiver(screen, {
      canvas: nativePlayback() ? options.rtcCanvas?.() : undefined,
      send: (message) => sendToSocket(socket, JSON.stringify({ ...message, rtc_epoch: epoch })),
      stats: reportPlayback,
      draw: afterInput,
      suspend: suspendInput,
      show: (canvas) => {
        if (!receiver || socket !== videoSocket || epoch !== rtcEpoch) return;
        const target = canvas ?? screen;
        if (!rtcActive) {
          setSurface(target);
          disposePlayer();
        }
        rtcActive = true;
        reportFrameOnce(target);
        options.onStats?.({ protocol: 'webrtc', player: canvas ? 'webcodecs' : 'video', rtcDecoderFallback: receiver.decoderFallback,
          width: canvas?.width ?? screen.videoWidth, height: canvas?.height ?? screen.videoHeight });
      },
      fallback: (reason) => {
        if (socket === videoSocket && epoch === rtcEpoch) fallbackRtc(reason);
      },
    });
  }

  /** 关闭当前视频 socket、RTC peer 和 MSE 解码器。 */
  function closeVideo(): void {
    const socket = videoSocket;
    setSurface(undefined);
    clearTimeout(frameTimeout);
    watches.get(viewer)?.leave();
    watches.delete(viewer);
    viewerId = '';
    videoSocket = null;
    closeRtc();
    rtcEpoch = -1;
    if (socket) {
      socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
      socket.close(1000);
    }
    disposePlayer();
  }

  /** 等到新画面真正出图后再接受输入，保留控制租约和心跳。 */
  function suspendInput() {
    if (!surface || !videoSocket) return;
    setSurface(undefined);
    frameReported = false;
    awaitFrame(videoSocket);
    options.onState('starting');
  }

  /** 切换画面前先按原画面尺寸释放手势。 */
  function setSurface(screen?: Screen) {
    if (surface === screen) return;
    clearSample();
    if (owned) bindInput();
    surface = screen;
    if (owned && surface) bindInput(surface);
  }

  /** 画面或租约切换后，旧回执与旧呈现回调全部失效。 */
  function clearSample() {
    if (!input) return;
    if (input.callback !== undefined && surface instanceof HTMLVideoElement)
      surface.cancelVideoFrameCallback?.(input.callback);
    input = undefined;
    options.onStats?.({ controlMs: undefined, nextFrameMs: undefined });
  }

  /** 仅记录回执后的首次绘制，不能据此判断应用是否处理了点击。 */
  function afterInput() {
    if (!input?.ack || input.shown) return;
    input.shown = true;
    input.callback = undefined;
    const elapsed = performance.now() - input.sent;
    if (elapsed <= 5000 && !document.hidden) options.onStats?.({ nextFrameMs: Math.round(elapsed) });
  }

  /** 每秒至多采样一次按下或按键，移动和抬起继续直发二进制。 */
  function sendInput(data: ArrayBuffer) {
    const bytes = new Uint8Array(data);
    const now = performance.now();
    if (receipts && !document.hidden && !clearing && (bytes[0] === 0 || bytes[0] === 2) &&
        bytes[1] === 0 && (!input || now - input.sent >= 1000 && input.shown)) {
      input = { sent: now };
      inputToken = inputToken >= 2147483647 ? 1 : inputToken + 1;
      return sendToSocket(controlSocket, JSON.stringify({
        type: 'control_base64', token: inputToken, data: btoa(String.fromCharCode(...bytes)),
      }));
    }
    return sendToSocket(controlSocket, data);
  }

  /** 同步目标单独掉线时只释放该目标收到的操作，恢复后忽略旧手势。 */
  function receiveSynced(data: ArrayBuffer) {
    if (!owned || !surface || !supportsInput(data)) return;
    const packet = remapInput(data, surface);
    if (!packet) return;
    const view = new DataView(packet);
    const type = view.getUint8(0);
    if (type === 0 || type === 2 || type === 4) {
      const id = type === 2 ? view.getBigInt64(2) : type === 0 ? view.getInt32(2) : 0;
      const key = `${type}:${id}`;
      const action = view.getUint8(1);
      if (action !== 0 && !syncedDown.has(key)) return;
      if (action === 1) syncedDown.delete(key);
      else syncedDown.set(key, packet);
    }
    if (sendInput(packet)) watches.get(viewer)?.control(true);
  }

  /** 旧组可能已失去输入源，目标自行释放仍按下的按键和触点。 */
  function releaseSynced() {
    for (const packet of syncedDown.values()) {
      const up = new DataView(packet.slice(0));
      up.setUint8(1, 1);
      if (up.getUint8(0) === 2) up.setUint16(22, 0);
      sendToSocket(controlSocket, up.buffer);
    }
    syncedDown.clear();
  }

  /** 仅在当前受控画面上监听输入。 */
  function bindInput(screen?: Screen) {
    if (!clearing) {
      clearing = true;
      keyboard?.cleanup();
      keyboard = undefined;
      pointer?.();
      pointer = undefined;
      releaseSynced();
      clearing = false;
    }
    if (screen) {
      keyboard = attachKeyboard(screen, viewer);
      pointer = attachPointer(screen, viewer, options.deviceId, () => rotation);
    }
  }

  /** 切换控制锁状态，并在失去锁时抬起所有活动触点。 */
  function setOwned(value: boolean, owner?: string): void {
    if (owned === value) {
      if (!value && owner) options.onControl(false, owner);
      return;
    }
    if (!value) bindInput();
    owned = value;
    watches.get(viewer)?.control(value);
    options.onControl(value, owner);
    if (!value) {
      clearSample();
      window.clearInterval(controlHeartbeat);
      controlHeartbeat = 0;
    } else {
      bindInput(surface);
      controlHeartbeat = window.setInterval(
        () => {
          if (!sendToSocket(controlSocket, JSON.stringify({ type: 'control_keepalive' }))) interrupted(false);
        },
        30_000,
      );
    }
  }

  /** 连续活跃窗口才判定积压。仅兼容播放器可直接跳转到缓冲尾部。 */
  function reportPlayback(data: Record<string, unknown>) {
    const now = performance.now();
    const lag = data.backlogMs;
    const slow = typeof lag === 'number' && lag >= 350;
    const behind = slow && lastLag !== undefined && now - lastLag < 2500;
    lastLag = slow ? now : undefined;
    if (behind && !rtcActive && player?.mseReady && !video.seeking && video.buffered.length)
      video.currentTime = Math.max(0, video.buffered.end(video.buffered.length - 1) - 0.12);
    options.onStats?.({ ...data, behind });
  }

  /** 共用观看时钟。网关详情仅在面板打开时采集，WebRTC 的网络统计由接收器提供。 */
  function measure() {
    if (!videoSocket || !options.onStats) return;
    const now = performance.now(),
      elapsed = now - sampleAt;
    if (elapsed < 800) return;
    if (input && (document.hidden || now - input.sent > 5000)) clearSample();
    sampleAt = now;
    probe = probe >= 2147483647 ? 1 : probe + 1;
    if (cadenceToken) options.onStats({ cadence: undefined });
    cadenceToken = 0;
    if (!options.grid && !document.hidden && options.inspecting?.()) {
      cadenceToken = probe;
      sendToSocket(videoSocket, JSON.stringify({ type: 'video_cadence', token: probe, windowMs: 1000 }));
    }
    if (rtcActive) return;
    const frames = useNative ? undefined : presented(video);
    const metrics = decoder?.sample(elapsed);
    const presentFps = metrics?.presentFps ?? (frames === undefined || frames < sampleFrames
      ? undefined : Math.round((frames - sampleFrames) * 1000 / elapsed));
    wsLag = undefined;
    if (sampleBytes && !document.hidden && elapsed <= 2500) {
      if (decoder) wsLag = metrics?.backlogMs;
      else if (player?.mseReady && video.buffered.length)
        wsLag = Math.max(0, Math.round((video.buffered.end(video.buffered.length - 1) - video.currentTime) * 1000));
    }
    reportPlayback({
      protocol,
      backlogMs: wsLag,
      kbps: Math.round((sampleBytes * 8) / elapsed),
      rxFps: protocol === 'raw-v2' ? Math.round(receivedFrames * 1000 / elapsed) : undefined,
      fps: presentFps, presentFps, decodeFps: metrics?.decodeFps, decodeMs: metrics?.decodeMs,
    });
    receivedFrames = sampleBytes = 0;
    sampleFrames = frames ?? 0;
    if (document.hidden) return;
    probeAt = now;
    sendToSocket(videoSocket, JSON.stringify({ type: 'video_ping', token: probe }));
  }

  /** 处理服务端会话信令、Raw v2 帧和旧 Annex-B 数据。 */
  function handleVideoMessage(data: string | ArrayBuffer): void {
    if (typeof data === 'string') {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.type === 'video_pong' && probeAt && message.token === probe && !rtcActive) {
        options.onStats?.({ rttMs: Math.round(performance.now() - probeAt) });
        probeAt = 0;
      } else if (message.type === 'video_cadence' && cadenceToken && message.token === cadenceToken && options.inspecting?.()) {
        cadenceToken = 0;
        options.onStats?.({ cadence: message.sample });
      } else if (message.type === 'rate_probe') {
        const media = rtcActive ? receiver?.feedback() :
          wsLag !== undefined && !document.hidden && performance.now() - sampleAt < 2000 ? { backlogMs: wsLag } : undefined;
        wsLag = undefined;
        sendToSocket(videoSocket, JSON.stringify({ type: 'rate_ack', token: message.token, media }));
      } else if (message.type === 'viewer_limit' || message.type === 'viewer_policy') {
        watches
          .get(viewer)
          ?.update(message.policy as Record<string, number | boolean>, Number(message.limit_seconds || 0));
      } else if (message.type === 'hello') {
        if (!videoSocket || watches.has(viewer)) return;
        const watch = joinWatch({
          grid: !!options.grid,
          tick: measure,
          send: (data) => sendToSocket(videoSocket, JSON.stringify(data)),
          stop: () =>
            void viewer.stop().catch(() => {
              /* socket already closed */
            }),
        });
        watches.set(viewer, watch);
        watch.update(message.policy as Record<string, number | boolean>, Number(message.limit_seconds || 0));
        if (owned) watch.control(true);
        if (!videoSocket) return;
        viewerId = String(message.client_id || '');
        bindControl();
        frameBus = message.video_upstream === 'framebus';
        protocol = String(message.video_transport || 'legacy-annexb');
        options.onStats?.({ protocol, session: message.session, upstream: message.video_upstream, rtcFallback: message.rtc_fallback_reason });
        options.onState('starting');
        nextReset = 0;
        useNative = !options.grid && !!options.mountCanvas && protocol === 'raw-v2' && message.video_codec === 'h264' && nativePlayback();
        if (protocol === 'raw-v2' || protocol === 'legacy-annexb') void startPlayback();
        if (message.rtc === true) void startRtc(Number(message.rtc_epoch || 0));
      } else if (message.type === 'rtc_ready') {
        void startRtc(Number(message.rtc_epoch));
      } else if (message.type === 'rtc_answer' && message.rtc_epoch === rtcEpoch && typeof message.sdp === 'string') {
        void receiver?.answer(message.sdp, message.restart === true);
      } else if (
        message.type === 'rtc_upstream_fallback' ||
        (message.type === 'rtc_fallback' && message.rtc_epoch === rtcEpoch)
      ) {
        fallbackRtc(String(message.rtc_fallback_reason || message.reason || 'server_fallback'), false);
      }
      return;
    }
    if (rtcActive) return;
    sampleBytes += data.byteLength;
    if (protocol === 'legacy-annexb') return feedLegacy(data);
    if (protocol !== 'raw-v2') return;
    try {
      const packet = parseRawPacket(data);
      if (lastSequence !== null && !isNewerSequence(packet.sequence, lastSequence)) return;
      if (
        lastGeneration !== null &&
        packet.configGeneration !== lastGeneration &&
        !isNewerSequence(packet.configGeneration, lastGeneration)
      )
        return;
      const sequenceGap = lastSequence !== null && (lastSequence + 1) >>> 0 !== packet.sequence;
      const configChanged = lastGeneration !== null && packet.configGeneration !== lastGeneration;
      if (sequenceGap || configChanged || packet.discontinuity) {
        startup.clear(player ?? undefined);
        decoder?.reset();
        if (!packet.keyframe) requestKeyframe();
      }
      lastSequence = packet.sequence;
      lastGeneration = packet.configGeneration;
      receivedFrames++;
      if (awaitingKeyframe && !packet.keyframe) return;
      if (packet.keyframe) {
        awaitingKeyframe = false;
        clearTimeout(resetTimer);
      }
      if (packet.width && packet.height) options.onStats?.({ width: packet.width, height: packet.height });
      if (decoder) return decoder.feed(packet);
      startup.feed(player, video, packet);
      if (!player?.mseReady) return;
      if (video.readyState >= 2) reportFrameOnce();
      if (video.buffered.length) {
        const edge = video.buffered.end(video.buffered.length - 1);
        const lag = edge - video.currentTime;
        const rate = lag > 0.45 ? 1.12 : lag < 0.18 ? 1 : lastRate;
        if (rate !== lastRate) video.playbackRate = lastRate = rate;
        if (lag > 1.5 && !video.seeking) video.currentTime = edge - 0.12;
      }
    } catch (error) {
      startup.clear(player ?? undefined);
      decoder?.reset();
      requestKeyframe();
      options.onNotice(error instanceof Error ? error.message : '视频帧无效');
    }
  }

  // Do not wait for another packet after the only frame of a static screen.
  function reportFrameOnce(screen: Screen = video) {
    setSurface(screen);
    if (frameReported) return;
    clearTimeout(frameTimeout);
    frameReported = true;
    retryCount = 0;
    options.onState('playing');
    options.onFrame?.();
    resumeControl();
  }

  /** 启动受 token 约束的视频会话，并绑定本轮 WebSocket 回调。 */
  async function connectVideo(): Promise<void> {
    const current = ++generation;
    closeVideo();
    lastSequence = null;
    lastGeneration = null;
    awaitingKeyframe = true;
    frameReported = false;
    if (!retryCount) options.onState('starting');
    const body = options.grid ? { profile: 'grid', max_fps: options.fps || 1 } : {};
    const started = await apiRequest<StartResponse>(
      `/api/devices/${encodeURIComponent(options.deviceId)}/mirror/start`,
      body,
    );
    if (destroyed || current !== generation) {
      if (started.viewer_token)
        void apiRequest(`/api/devices/${encodeURIComponent(options.deviceId)}/mirror/stop-self`, {
          viewer_token: started.viewer_token,
        }).catch(() => {
          /* Reservation expires server-side. */
        });
      return;
    }
    if (retryCount && started.ok === false) return retry();
    if (!started.ok || !started.viewer_token) throw new Error(t('设备无法启动投屏', 'Could not start mirroring'));
    viewerToken = started.viewer_token;
    const query = new URLSearchParams({ viewer_token: started.viewer_token });
    if (options.grid) query.set('view', 'grid');
    else if (allowRtc) query.set('rtc', '1');
    const socket = new WebSocket(wsUrl(`/ws/devices/${encodeURIComponent(options.deviceId)}/video?${query}`));
    videoSocket = socket;
    sampleBytes = sampleFrames = probe = probeAt = 0;
    sampleAt = performance.now();
    awaitFrame(socket);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = (event) => {
      if (videoSocket === socket) handleVideoMessage(event.data as string | ArrayBuffer);
    };
    socket.onclose = (event) => {
      if (videoSocket !== socket || destroyed) return;
      if ([1000, 4401, 4403, 4404, 4410, 4412].includes(event.code)) release();
      else interrupted(true);
      closeVideo();
      viewerToken = '';
      if (event.code === 4412 || event.code === 1000) {
        options.onState('idle');
        return;
      }
      if ([4401, 4403, 4404, 4410].includes(event.code)) {
        options.onState('error', event.reason || `投屏连接关闭 (${event.code})`);
        return;
      }
      retry();
    };
    socket.onerror = () => socket.close();
  }

  /** 视频断线与设备重启期间的启动失败共用重试次数，收到首帧后重置。 */
  function retry() {
    const delays = [1000, 3000, 7000, 15_000, 30_000, 60_000];
    if (retryCount >= delays.length) {
      cancelRecovery();
      options.onState('error', t('视频连接多次失败，请重试', 'Could not reconnect. Please retry.'));
      return;
    }
    const delay = Math.round(delays[retryCount++] * (0.8 + Math.random() * 0.4));
    retryTimer = window.setTimeout(() => void scheduleStart(), delay);
    options.onState('retrying');
  }

  // Only the current reservation can surface a failure or clear the pending operation.
  function scheduleStart() {
    const job = connectVideo()
      .catch((error) => {
        if (starting !== job || destroyed) return;
        if (retryCount && error instanceof ApiError && (!error.status || error.status >= 500)) return retry();
        cancelRecovery();
        options.onState('error', errorText(error));
      })
      .finally(() => {
        if (starting === job) starting = undefined;
      });
    starting = job;
    return job;
  }

  // Link the authenticated video client to its control socket in either handshake order.
  function bindControl() {
    if (viewerId) sendToSocket(controlSocket, JSON.stringify({ type: 'bind_viewer', id: viewerId }));
  }

  // A transport loss may resume only a previously granted lease on this same viewer.
  // Never queue input, copy takeover intent, or rejoin a synchronized group.
  let recoverUntil = 0;
  let recoveryTimer = 0;
  let recoveryAttempt = 0;

  function cancelRecovery() {
    window.clearTimeout(recoveryTimer);
    recoverUntil = recoveryTimer = recoveryAttempt = 0;
  }

  function resumeControl() {
    if (!recoverUntil || recoveryTimer || destroyed || owned || pending || !viewerId || !surface || !frameReported) return;
    const delay = [200, 800, 2000][recoveryAttempt];
    if (delay === undefined || Date.now() + delay >= recoverUntil) return cancelRecovery();
    recoveryTimer = window.setTimeout(() => {
      recoveryTimer = 0;
      if (Date.now() >= recoverUntil) return cancelRecovery();
      if (!viewerId || !surface || !frameReported || videoSocket?.readyState !== WebSocket.OPEN) return;
      recoveryAttempt++;
      void acquire(false, true);
    }, delay);
  }

  function interrupted(videoLost: boolean) {
    if (owned) recoverUntil = Date.now() + 30_000;
    window.clearTimeout(recoveryTimer);
    recoveryTimer = 0;
    disconnectControl();
    if (!videoLost) resumeControl();
  }

  function release() {
    cancelRecovery();
    disconnectControl();
  }

  // Terminate a pending request and release input before giving up the lease.
  function disconnectControl() {
    const socket = controlSocket;
    const held = owned;
    finish?.(false);
    setOwned(false);
    receipts = false;
    controlSocket = null;
    if (!socket) return;
    if (held) sendToSocket(socket, JSON.stringify({ type: 'release_control' }));
    socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
    socket.close();
  }

  // A viewer can have only one acquisition in flight. Old sockets never update the new lease.
  function acquire(force = false, onlyIfFree = false): Promise<boolean> {
    if (destroyed) return Promise.resolve(false);
    if (owned) return Promise.resolve(true);
    if (pending) return pending;
    const socket = (controlSocket = new WebSocket(
      wsUrl(`/ws/devices/${encodeURIComponent(options.deviceId)}/control`),
    ));
    pending = new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(release, 8000);
      finish = (ok) => {
        window.clearTimeout(timer);
        finish = undefined;
        pending = null;
        resolve(ok);
      };
    });
    socket.onopen = () => {
      if (socket !== controlSocket) return;
      bindControl();
      sendToSocket(
        socket,
        JSON.stringify({
          type: force ? 'takeover_control' : 'acquire_control',
          force,
          only_if_free: onlyIfFree,
        }),
      );
    };
    socket.onmessage = (event) => {
      if (socket !== controlSocket) return;
      let message: { type: string; ok?: boolean; owner?: string; control_ack?: boolean; token?: number };
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'hello') {
        receipts = message.control_ack === true && !!options.onStats && !options.grid;
      } else if (message.type === 'control_ack' && input && !input.ack && message.token === inputToken) {
        const elapsed = performance.now() - input.sent;
        if (document.hidden || elapsed > 5000) return clearSample();
        input.ack = true;
        options.onStats?.({ controlMs: Math.round(elapsed), nextFrameMs: undefined });
        if (surface instanceof HTMLVideoElement)
          input.callback = surface.requestVideoFrameCallback?.(afterInput);
      } else if (message.type === 'control_lock') {
        const grant = message.ok === true;
        cancelRecovery();
        setOwned(grant, message.owner || undefined);
        finish?.(grant);
        if (!grant) release();
      } else if (message.type === 'input_error' && owned) {
        // A drag may produce several failures. Keep the lease and never replay the input.
        const now = performance.now();
        if (now >= nextInputNotice) {
          nextInputNotice = now + 3000;
          options.onNotice(t('设备未确认操作，请查看画面后再试', 'Input unconfirmed. Check the screen before trying again.'));
        }
      } else if (['control_released', 'control_error', 'error'].includes(message.type)) release();
    };
    // Let close supply the server's reason. Authorization and deliberate closes are terminal.
    socket.onerror = () => socket.close();
    socket.onclose = (event) => {
      if (socket !== controlSocket) return;
      if ([1006, 1011, 1012, 1013].includes(event.code)) interrupted(false);
      else release();
    };
    return pending;
  }

  // A disconnected or superseded viewer can only cancel its own server reservation.
  function retire() {
    const token = viewerToken;
    viewerToken = '';
    generation++;
    starting = undefined;
    window.clearTimeout(retryTimer);
    release();
    closeVideo();
    if (token)
      return request(`/api/devices/${encodeURIComponent(options.deviceId)}/mirror/stop-self`, {
        method: 'POST',
        body: { viewer_token: token },
        keepalive: true,
      });
  }

  const viewer: Viewer = {
    async start() {
      if (destroyed || videoSocket) return;
      if (starting) return starting;
      window.clearTimeout(retryTimer);
      retryCount = 0;
      return scheduleStart();
    },
    async stop() {
      const done = retire();
      options.onState('idle');
      await done;
    },
    destroy() {
      destroyed = true;
      void retire()?.catch(() => {
        /* Closing the socket also releases an active viewer. */
      });
    },
    acquire(force, onlyIfFree) {
      cancelRecovery();
      return acquire(force, onlyIfFree);
    },
    release,
    send(data) {
      if (!owned || !surface || !supportsInput(data)) return false;
      const sent = sendInput(data);
      if (!sent && !clearing) interrupted(false);
      if (sent) {
        watches.get(viewer)?.control(true);
        const targets = synchronizedTargets();
        if (!targets.includes(viewer)) return true;
        for (const target of targets) {
          if (target !== viewer) syncReceivers.get(target)?.(data);
        }
      }
      return sent;
    },
    setRotation(degrees) {
      if (rotation !== degrees) pointer?.cancel();
      rotation = degrees;
    },
    key(code) {
      const packet = new ArrayBuffer(14);
      const view = new DataView(packet);
      view.setUint8(0, 0);
      view.setInt32(2, code);
      view.setUint32(6, 0);
      view.setUint32(10, 0);
      viewer.send(packet);
      const up = packet.slice(0);
      new DataView(up).setUint8(1, 1);
      viewer.send(up);
    },
    cancelInput() {
      if (!owned || clearing) return;
      clearing = true;
      pointer?.cancel();
      keyboard?.cancel();
      releaseSynced();
      clearing = false;
    },
    keyboard() {
      if (!frameBus) keyboard?.open();
    },
    text(value) {
      if (!owned || !value || frameBus) return;
      const encoder = new TextEncoder();
      let chunk = '';
      let size = 0;
      const chunks: string[] = [];
      for (const character of value) {
        const nextSize = encoder.encode(character).byteLength;
        if (size + nextSize > 4096) {
          chunks.push(chunk);
          chunk = '';
          size = 0;
        }
        chunk += character;
        size += nextSize;
      }
      if (chunk) chunks.push(chunk);
      for (const part of chunks) {
        const bytes = encoder.encode(part);
        const clipboard =
          bytes.length > 300 ||
          [...part].some((character) => {
            const code = character.codePointAt(0) || 0;
            return code < 32 || code > 126;
          });
        const packet = new ArrayBuffer((clipboard ? 14 : 5) + bytes.length);
        const view = new DataView(packet);
        if (clipboard) {
          view.setUint8(0, 9);
          view.setUint32(1, 0);
          view.setUint32(5, ++clipboardSequence);
          view.setUint8(9, 1);
          view.setUint32(10, bytes.length);
          new Uint8Array(packet, 14).set(bytes);
        } else {
          view.setUint8(0, 1);
          view.setUint32(1, bytes.length);
          new Uint8Array(packet, 5).set(bytes);
        }
        if (!viewer.send(packet)) return;
      }
    },
    get clientId() {
      return viewerId;
    },
    get owned() {
      return owned;
    },
    get protocol() {
      return rtcActive ? 'webrtc' : protocol;
    },
  };
  syncReceivers.set(viewer, receiveSynced);
  return viewer;
}

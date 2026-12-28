import { isNewerSequence, parseRawPacket, RawStartupQueue, type JMuxerPlayer } from './raw-v2';
import { errorText, t } from '../app';
import { request, wsUrl } from '../api';
import { attachKeyboard } from './keyboard';
import JMuxer from 'jmuxer';
import { joinWatch } from './watch';
import { openReceiver } from './rtc';

export type ViewerState = 'starting' | 'playing' | 'retrying' | 'idle' | 'error';
export interface ViewerOptions {
  deviceId: string;
  grid?: boolean;
  fps?: number;
  onState: (state: ViewerState, detail?: string) => void;
  onControl: (owned: boolean, owner?: string) => void;
  onNotice: (message: string) => void;
  onStats?: (data: Record<string, unknown>) => void;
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
  keyboard?():void;
  cancelInput?():void;
  readonly owned: boolean;
  readonly protocol: string;
  readonly clientId?:string;
}

interface StartResponse { ok?: boolean; viewer_token?: string }
let synchronizedTargets: () => Viewer[] = () => [];
const viewerVideos = new WeakMap<Viewer, HTMLVideoElement>();
const viewerControlSockets = new WeakMap<Viewer, WebSocket>();
const watches = new WeakMap<Viewer, ReturnType<typeof joinWatch>>();

/** 设置触控同步目标，由工作台返回当前已授权的同步组。 */
export function setTargets(targets: () => Viewer[]): void {
  synchronizedTargets = targets;
}

/** 创建管理单个设备视频、控制租约和触控输入的 Viewer。 */
export function createViewer(video: HTMLVideoElement, options: ViewerOptions): Viewer {
  let videoSocket: WebSocket | null = null;
  let starting:Promise<void>|undefined;
  let sampleAt=0,sampleBytes=0,sampleFrames=0,probe=0,probeAt=0,frameTimeout=0;
  let controlSocket: WebSocket | null = null;
  let player: JMuxerPlayer | null = null;
  let owned = false;
  let destroyed = false;
  let generation = 0;
  let protocol = 'pending';
  let lastSequence: number | null = null;
  let lastGeneration: number | null = null;
  let awaitingKeyframe = true;
  let rotation = 0;
  let viewerToken = '';
  let rtcEpoch = 0;
  let receiver:ReturnType<typeof openReceiver>;
  let rtcActive = false;
  let loaded:(()=>void)|undefined;
  let lastRate=1;
  let frameReported = false;
  let retryTimer = 0;
  let retryCount = 0;
  let controlHeartbeat = 0;
  let viewerId = '';
  let pending: Promise<boolean> | null = null;
  let finish: ((ok: boolean) => void) | undefined;
  let keyboard:ReturnType<typeof attachKeyboard>|undefined;
  let clearing = false;
  const pointers = new Map<number, { x: number; y: number }>();
  let rightButton = false;
  let clipboardSequence = 0;
  const startup = new RawStartupQueue();

  /** 在 WebSocket 可写时发送媒体控制数据。 */
  function sendToSocket(socket: WebSocket | null, data: string | ArrayBuffer): boolean {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try { socket.send(data); return true; } catch { return false; }
  }

  /** 按目标解码尺寸换算同步触点，同时保留触控包的其他字段。 */
  function remapTouch(data: ArrayBuffer, target: Viewer): ArrayBuffer {
    const targetVideo = viewerVideos.get(target);
    if (!targetVideo || data.byteLength !== 32 || new DataView(data).getUint8(0) !== 2) return data;
    const source = new DataView(data);
    const width = source.getUint16(18), height = source.getUint16(20);
    const targetWidth = Math.max(1, targetVideo.videoWidth), targetHeight = Math.max(1, targetVideo.videoHeight);
    if (!width || !height || (width === targetWidth && height === targetHeight)) return data;
    const copy = data.slice(0);
    const view = new DataView(copy);
    view.setInt32(10, Math.round(Math.max(0, Math.min(1, source.getInt32(10) / Math.max(1, width - 1))) * (targetWidth - 1)));
    view.setInt32(14, Math.round(Math.max(0, Math.min(1, source.getInt32(14) / Math.max(1, height - 1))) * (targetHeight - 1)));
    view.setUint16(18, targetWidth); view.setUint16(20, targetHeight);
    return copy;
  }

  /** 通过共享 API 客户端发送带会话、CSRF 和设备标识的请求。 */
  function apiRequest<T>(path: string, body?: unknown): Promise<T> {
    return request<T>(path, { method: 'POST', query: { compact: true }, body });
  }

  /** 清空解码器与视频源，避免会话切换显示上一设备画面。 */
  function disposePlayer(): void {
    if (loaded) video.removeEventListener('loadeddata', loaded);
    loaded = undefined;
    startup.clear(player || undefined);
    player?.destroy();
    player = null;
    if (lastRate!==1) video.playbackRate=lastRate=1;
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
  }

  // Use a fresh MSE pipeline after RTC fallback; a destroyed SourceBuffer cannot resume.
  function startMuxer() {
    if (player || !videoSocket) return;
    const socket = videoSocket;
    awaitingKeyframe = true;
    lastSequence = lastGeneration = null;
    video.muted = video.autoplay = video.playsInline = true;
    loaded = () => {
      if (socket !== videoSocket || !player || rtcActive) return;
      reportFrameOnce();
    };
    video.addEventListener('loadeddata',loaded);
    const muxer = new JMuxer({node:video,mode:'video',flushingTime:0,fps:options.fps||30,
      videoCodec:'H264',clearBuffer:true,onReady:()=>{
        if (player!==muxer || socket!==videoSocket) return;
        if (protocol==='raw-v2' && !startup.flush(player,video)) sendToSocket(socket,JSON.stringify({type:'player_reset'}));
      }});
    player=muxer;
    player.useServerCadence=true;
  }

  // Stop the retired receiver before switching to a new epoch or returning to MSE.
  function fallbackRtc(reason:string,notify=true) {
    receiver?.close();
    receiver=undefined;
    if (rtcActive) {
      rtcActive=false;
      disposePlayer();
      frameReported=false;
      options.onState('starting');
      startMuxer();
    }
    options.onStats?.({ protocol, fallback:reason });
    if (notify) sendToSocket(videoSocket,JSON.stringify({type:'rtc_fallback',rtc_epoch:rtcEpoch,reason}));
  }

  // Keep WS playing until an authenticated receiver has a decoded current frame.
  function startRtc(epoch:number) {
    if (options.grid || protocol!=='raw-v2' || !videoSocket || (receiver && epoch===rtcEpoch)) return;
    if(receiver) fallbackRtc('epoch_changed',false);
    rtcEpoch=epoch;
    const socket=videoSocket;
    receiver=openReceiver(video,{
      send:message=>sendToSocket(socket,JSON.stringify({...message,rtc_epoch:epoch})),
      stats:data=>options.onStats?.(data),
      show:stream=>{
        if(socket!==videoSocket || epoch!==rtcEpoch) return;
        disposePlayer();
        rtcActive=true;
        video.srcObject=stream;
        void video.play().catch(()=>{
          if(socket===videoSocket && rtcActive && epoch===rtcEpoch) fallbackRtc('autoplay');
        });
        reportFrameOnce();
        options.onStats?.({protocol:'webrtc'});
      },
      fallback:reason=>{
        if(socket===videoSocket && epoch===rtcEpoch) fallbackRtc(reason);
      },
    });
  }

  /** 关闭当前视频 socket、RTC peer 和 MSE 解码器。 */
  function closeVideo(): void {
    const socket = videoSocket;
    clearTimeout(frameTimeout);
    watches.get(viewer)?.leave();
    watches.delete(viewer);
    viewerId = '';
    videoSocket = null;
    receiver?.close();
    receiver=undefined;
    rtcActive=false;
    rtcEpoch=0;
    if (socket) {
      socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
      socket.close(1000);
    }
    disposePlayer();
  }

  /** 切换控制锁状态，并在失去锁时抬起所有活动触点。 */
  function setOwned(value: boolean, owner?: string): void {
    if (owned === value) {
      if (!value && owner) options.onControl(false, owner);
      return;
    }
    if (!value && !clearing) {
      clearing = true;
      keyboard?.cleanup();
      keyboard=undefined;
      for (const [id, point] of pointers) sendTouch(1, point.x, point.y, id);
      if (rightButton) sendScreen(1);
      clearing = false;
    }
    owned = value;
    watches.get(viewer)?.control(value);
    options.onControl(value, owner);
    if (!value) {
      window.clearInterval(controlHeartbeat);
      controlHeartbeat = 0;
      for (const id of pointers.keys()) {
        try { if (video.hasPointerCapture(id)) video.releasePointerCapture(id); } catch { /* pointer may already be cancelled */ }
      }
      pointers.clear();
      rightButton = false;
      removeInput();
    } else {
      keyboard=attachKeyboard(video,viewer);
      installInput();
      controlHeartbeat = window.setInterval(() => sendToSocket(controlSocket, JSON.stringify({ type: 'control_keepalive' })), 30_000);
    }
  }

  /** 编码 scrcpy 二进制触控事件并通过同步路由发送。 */
  function sendTouch(action: number, x: number, y: number, id: number): void {
    const width = Math.max(1, video.videoWidth);
    const height = Math.max(1, video.videoHeight);
    const bytes = new ArrayBuffer(32);
    const view = new DataView(bytes);
    view.setUint8(0, 2); view.setUint8(1, action);
    view.setInt32(2, 0); view.setUint32(6, id);
    view.setInt32(10, Math.round(x)); view.setInt32(14, Math.round(y));
    view.setUint16(18, width); view.setUint16(20, height);
    view.setUint16(22, action === 1 ? 0 : 65535);
    view.setUint32(24, 0); view.setUint32(28, 0);
    viewer.send(bytes);
  }

  /** 编码 scrcpy 的屏幕返回键事件。 */
  function sendScreen(action: number): void {
    const packet = Uint8Array.of(4, action).buffer;
    viewer.send(packet);
  }

  /** 将滚轮增量编码为 scrcpy 16 位定点滚动事件。 */
  function onWheel(event: WheelEvent): void {
    if (!owned || event.ctrlKey || event.metaKey || pointers.size || rightButton) return;
    const target = event.target;
    if (target instanceof Element && target.closest('button,a,input,select,textarea,[contenteditable="true"]')) return;
    event.preventDefault();
    const point = coordinates(event as unknown as PointerEvent);
    const scale = event.deltaMode === 1 ? 1 : event.deltaMode === 2 ? 16 : 1 / 40;
    const fixed = (value: number) => Math.max(-32768, Math.min(32767, Math.trunc(((value * scale) / 16) * 32768)));
    const packet = new ArrayBuffer(21);
    const view = new DataView(packet);
    view.setUint8(0, 3); view.setInt32(1, point.x); view.setInt32(5, point.y);
    view.setUint16(9, Math.max(1, video.videoWidth)); view.setUint16(11, Math.max(1, video.videoHeight));
    view.setInt16(13, fixed(event.deltaX)); view.setInt16(15, fixed(event.deltaY)); view.setInt32(17, 0);
    viewer.send(packet);
  }

  /** 将浏览器坐标映射到视频源像素并应用视图旋转。 */
  function coordinates(event: PointerEvent): { x: number; y: number } {
    const rect = video.getBoundingClientRect();
    let x = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
    let y = Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height)));
    if (rotation === 90) [x, y] = [y, 1 - x];
    else if (rotation === -90) [x, y] = [1 - y, x];
    else if (rotation === 180) [x, y] = [1 - x, 1 - y];
    return { x: Math.round(x * Math.max(0, video.videoWidth - 1)), y: Math.round(y * Math.max(0, video.videoHeight - 1)) };
  }

  /** 处理已授权的触点按下并开始独立触点追踪。 */
  function onPointerDown(event: PointerEvent): void {
    if (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(event.target.tagName)) return;
    if (event.pointerType === 'mouse' && event.button === 2 && owned) {
      event.preventDefault();
      video.setPointerCapture(event.pointerId);
      rightButton = true;
      sendScreen(0);
      return;
    }
    if (!owned || pointers.size >= 10 || pointers.has(event.pointerId) ||
        (event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(event.target.tagName))) return;
    event.preventDefault();
    video.setPointerCapture(event.pointerId);
    const point = coordinates(event);
    pointers.set(event.pointerId, point);
    sendTouch(0, point.x, point.y, event.pointerId >>> 0);
  }

  /** 处理活动触点移动，保留每根手指的最新位置。 */
  function onPointerMove(event: PointerEvent): void {
    if (!owned || !pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = coordinates(event);
    pointers.set(event.pointerId, point);
    sendTouch(2, point.x, point.y, event.pointerId >>> 0);
  }

  /** 处理触点抬起或取消并从追踪表移除触点。 */
  function onPointerUp(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button === 2 && rightButton) {
      event.preventDefault();
      rightButton = false;
      sendScreen(1);
      return;
    }
    if (!pointers.has(event.pointerId)) return;
    event.preventDefault();
    const point = coordinates(event);
    sendTouch(1, point.x, point.y, event.pointerId >>> 0);
    pointers.delete(event.pointerId);
  }

  /** 仅在控制通道存在时绑定触控监听器。 */
  function installInput(): void {
    video.style.touchAction = 'none';
    video.addEventListener('pointerdown', onPointerDown);
    video.addEventListener('pointermove', onPointerMove);
    video.addEventListener('pointerup', onPointerUp);
    video.addEventListener('pointercancel', onPointerUp);
    video.addEventListener('wheel', onWheel, { passive: false });
    video.addEventListener('contextmenu', preventContextMenu);
  }

  /** 移除触控监听器并恢复视频默认触摸行为。 */
  function removeInput(): void {
    video.removeEventListener('pointerdown', onPointerDown);
    video.removeEventListener('pointermove', onPointerMove);
    video.removeEventListener('pointerup', onPointerUp);
    video.removeEventListener('pointercancel', onPointerUp);
    video.removeEventListener('wheel', onWheel);
    video.removeEventListener('contextmenu', preventContextMenu);
    video.style.touchAction = '';
  }

  /** 阻止浏览器菜单覆盖设备右键操作。 */
  function preventContextMenu(event: Event): void { event.preventDefault(); }

  // Measure WS only while it is the active transport. A static screen has no frame traffic.
  function measure() {
    if(!videoSocket||rtcActive||!options.onStats) return;
    const now=performance.now(),elapsed=now-sampleAt;
    if(elapsed<800) return;
    const frames=video.getVideoPlaybackQuality?.().totalVideoFrames;
    options.onStats({protocol,kbps:Math.round(sampleBytes*8/elapsed),
      fps:frames===undefined?undefined:Math.max(0,Math.round((frames-sampleFrames)*1000/elapsed))});
    sampleAt=now;
    sampleBytes=0;
    sampleFrames=frames??0;
    if(document.hidden) return;
    probeAt=now;
    probe=probe>=2147483647?1:probe+1;
    sendToSocket(videoSocket,JSON.stringify({type:'video_ping',token:probe}));
  }

  /** 处理服务端会话信令、Raw v2 帧和旧 Annex-B 数据。 */
  function handleVideoMessage(data: string | ArrayBuffer): void {
    if (typeof data === 'string') {
      let message: Record<string, unknown>;
      try { message = JSON.parse(data) as Record<string, unknown>; } catch { return; }
      if (message.type==='video_pong' && probeAt && message.token===probe && !rtcActive) {
        options.onStats?.({rttMs:Math.round(performance.now()-probeAt)});
        probeAt=0;
      } else if (message.type === 'rate_probe') {
        sendToSocket(videoSocket, JSON.stringify({type:'rate_ack',token:message.token,media:receiver?.feedback()}));
      } else if (message.type==='viewer_limit'||message.type==='viewer_policy') {
        watches.get(viewer)?.update(message.policy as Record<string,number|boolean>,Number(message.limit_seconds||0));
      } else if (message.type === 'hello') {
        if(!videoSocket||watches.has(viewer)) return;
        const watch=joinWatch({
          grid:!!options.grid,tick:measure,
          send:data=>sendToSocket(videoSocket,JSON.stringify(data)),
          stop:()=>void viewer.stop().catch(()=>{ /* socket already closed */ }),
        });
        watches.set(viewer,watch);
        watch.update(message.policy as Record<string,number|boolean>,Number(message.limit_seconds||0));
        if(owned) watch.control(true);
        if(!videoSocket) return;
        viewerId = String(message.client_id || '');
        bindControl();
        protocol = String(message.video_transport || 'legacy-annexb');
        options.onStats?.({ protocol, session: message.session });
        options.onState('starting');
        if (protocol === 'raw-v2' || protocol === 'legacy-annexb') startMuxer();
        if (message.rtc === true) startRtc(Number(message.rtc_epoch || 0));
      } else if (message.type === 'rtc_ready') {
        startRtc(Number(message.rtc_epoch));
      } else if (message.type === 'rtc_answer' && message.rtc_epoch===rtcEpoch && typeof message.sdp==='string') {
        void receiver?.answer(message.sdp,message.restart===true);
      } else if (message.type==='rtc_upstream_fallback' || (message.type==='rtc_fallback' && message.rtc_epoch===rtcEpoch)) {
        fallbackRtc(String(message.reason||'server_fallback'),false);
      }
      return;
    }
    if (!player || rtcActive) return;
    sampleBytes+=data.byteLength;
    if (protocol === 'legacy-annexb') {
      player.feed({ video: new Uint8Array(data), duration: Math.round(1000 / (options.fps || 30)), isLastVideoFrameComplete: true });
      if (video.readyState >= 2) reportFrameOnce();
      return;
    }
    try {
      const packet = parseRawPacket(data);
      if (lastSequence !== null && !isNewerSequence(packet.sequence, lastSequence)) return;
      if (lastGeneration !== null && packet.configGeneration !== lastGeneration &&
          !isNewerSequence(packet.configGeneration, lastGeneration)) return;
      const sequenceGap = lastSequence !== null && ((lastSequence + 1) >>> 0) !== packet.sequence;
      const configChanged = lastGeneration !== null && packet.configGeneration !== lastGeneration;
      if (sequenceGap || configChanged || packet.discontinuity) {
        startup.clear(player);
        awaitingKeyframe = true;
        sendToSocket(videoSocket, JSON.stringify({ type: 'player_reset' }));
      }
      lastSequence = packet.sequence;
      lastGeneration = packet.configGeneration;
      if (awaitingKeyframe && !packet.keyframe) return;
      if (packet.keyframe) awaitingKeyframe = false;
      if (packet.width && packet.height) options.onStats?.({ width: packet.width, height: packet.height });
      startup.feed(player, video, packet);
      if (video.readyState >= 2) reportFrameOnce();
      if (video.buffered.length) {
        const edge=video.buffered.end(video.buffered.length-1);
        const lag=edge-video.currentTime;
        const rate=lag>0.45?1.12:lag<0.18?1:lastRate;
        if (rate!==lastRate) video.playbackRate=lastRate=rate;
        if (lag>1.5 && !video.seeking) video.currentTime=edge-0.12;
      }
    } catch (error) {
      awaitingKeyframe=true;
      startup.clear(player);
      sendToSocket(videoSocket,JSON.stringify({type:'player_reset'}));
      options.onNotice(error instanceof Error ? error.message : '视频帧无效');
    }
  }

  // Do not wait for another packet after the only frame of a static screen.
  function reportFrameOnce() {
    if (frameReported) return;
    clearTimeout(frameTimeout);
    frameReported=true;
    retryCount=0;
    options.onState('playing');
    options.onFrame?.();
  }

  /** 启动受 token 约束的视频会话，并绑定本轮 WebSocket 回调。 */
  async function connectVideo(): Promise<void> {
    const current = ++generation;
    closeVideo();
    lastSequence = null;
    lastGeneration = null;
    awaitingKeyframe = true;
    frameReported = false;
    options.onState('starting');
    const body=options.grid?{profile:'grid',max_fps:options.fps||1}:{};
    const started = await apiRequest<StartResponse>(`/api/devices/${encodeURIComponent(options.deviceId)}/mirror/start`,body);
    if (destroyed || current !== generation) {
      if (started.viewer_token) void apiRequest(`/api/devices/${encodeURIComponent(options.deviceId)}/mirror/stop-self`, { viewer_token: started.viewer_token }).catch(()=>{ /* Reservation expires server-side. */ });
      return;
    }
    if (!started.ok || !started.viewer_token) throw new Error(t('设备无法启动投屏','Could not start mirroring'));
    viewerToken = started.viewer_token;
    const query = new URLSearchParams({ viewer_token: started.viewer_token });
    if (!options.grid) query.set('rtc', '1'); else query.set('view', 'grid');
    const socket = new WebSocket(wsUrl(`/ws/devices/${encodeURIComponent(options.deviceId)}/video?${query}`));
    videoSocket = socket;
    sampleBytes=sampleFrames=probe=probeAt=0;
    sampleAt=performance.now();
    // A successful handshake without a playable frame must not leave a permanent spinner.
    frameTimeout=window.setTimeout(()=>{
      if(socket===videoSocket&&!frameReported) socket.close(4000,'frame timeout');
    },18000);
    socket.binaryType = 'arraybuffer';
    socket.onmessage = event => { if (videoSocket === socket) handleVideoMessage(event.data as string | ArrayBuffer); };
    socket.onclose = event => {
      if (videoSocket !== socket || destroyed) return;
      closeVideo();
      viewerToken = '';
      viewer.release();
      if (event.code === 4412 || event.code === 1000) {
        options.onState('idle');
        return;
      }
      if ([4401,4403,4404,4410].includes(event.code)) {
        options.onState('error', event.reason || `投屏连接关闭 (${event.code})`);
        return;
      }
      const delays = [1000, 3000, 7000, 15_000, 30_000, 60_000];
      if (retryCount >= delays.length) {
        options.onState('error', '视频连接多次失败，请重试');
        return;
      }
      options.onState('retrying');
      const delay = Math.round(delays[retryCount++] * (0.8 + Math.random() * 0.4));
      retryTimer = window.setTimeout(()=>{void scheduleStart()},delay);
    };
    socket.onerror = () => socket.close();
  }

  // Only the current reservation can surface a failure or clear the pending operation.
  function scheduleStart() {
    const job=connectVideo().catch(error=>{
      if(starting===job&&!destroyed) options.onState('error',errorText(error));
    }).finally(()=>{if(starting===job) starting=undefined});
    starting=job;
    return job;
  }

  // Link the authenticated video client to its control socket in either handshake order.
  function bindControl() {
    if (viewerId) sendToSocket(controlSocket, JSON.stringify({ type:'bind_viewer',id:viewerId }));
  }

  // Terminate a pending request and release input before giving up the lease.
  function release() {
    const socket = controlSocket;
    const held = owned;
    finish?.(false);
    setOwned(false);
    controlSocket = null;
    viewerControlSockets.delete(viewer);
    if (!socket) return;
    if (held) sendToSocket(socket, JSON.stringify({ type:'release_control' }));
    socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
    socket.close();
  }

  // A viewer can have only one acquisition in flight. Old sockets never update the new lease.
  function acquire(force=false, onlyIfFree=false): Promise<boolean> {
    if (destroyed) return Promise.resolve(false);
    if (owned) return Promise.resolve(true);
    if (pending) return pending;
    const socket = controlSocket = new WebSocket(wsUrl(`/ws/devices/${encodeURIComponent(options.deviceId)}/control`));
    viewerControlSockets.set(viewer,socket);
    pending = new Promise<boolean>(resolve=>{
      const timer=window.setTimeout(release,8000);
      finish=ok=>{
        window.clearTimeout(timer);
        finish=undefined;
        pending=null;
        resolve(ok);
      };
    });
    socket.onopen=()=>{
      if (socket!==controlSocket) return;
      bindControl();
      sendToSocket(socket,JSON.stringify({type:force?'takeover_control':'acquire_control',force,only_if_free:onlyIfFree}));
    };
    socket.onmessage=event=>{
      if (socket!==controlSocket) return;
      let message:{type:string;ok?:boolean;owner?:string};
      try {message=JSON.parse(event.data)} catch {return}
      if(message.type==='control_lock') {
        const grant=message.ok===true;
        setOwned(grant,message.owner||undefined);
        finish?.(grant);
        if(!grant) release();
      } else if(['control_released','control_error','error'].includes(message.type)) release();
    };
    socket.onclose=socket.onerror=()=>{if (socket===controlSocket) release()};
    return pending;
  }

  // A disconnected or superseded viewer can only cancel its own server reservation.
  function retire() {
    const token=viewerToken;
    viewerToken='';
    generation++;
    starting=undefined;
    window.clearTimeout(retryTimer);
    release();
    closeVideo();
    if (token) return request(`/api/devices/${encodeURIComponent(options.deviceId)}/mirror/stop-self`,{
      method:'POST',body:{viewer_token:token},keepalive:true,
    });
  }

  const viewer: Viewer = {
    async start() {
      if(destroyed||videoSocket) return;
      if(starting) return starting;
      window.clearTimeout(retryTimer);
      retryCount=0;
      return scheduleStart();
    },
    async stop() {
      const done=retire();
      options.onState('idle');
      await done;
    },
    destroy() {
      destroyed = true;
      void retire()?.catch(()=>{ /* Closing the socket also releases an active viewer. */ });
    },
    acquire,
    release,
    send(data) {
      if (!owned) return false;
      const sent = sendToSocket(controlSocket, data);
      if (!sent && !clearing) release();
      if (sent) {
        watches.get(viewer)?.control(true);
        const targets=synchronizedTargets();
        if(!targets.includes(viewer)) return true;
        for (const target of targets) {
          if (target !== viewer && target.owned) {
            const packet = data.byteLength === 32 && new DataView(data).getUint8(0) === 2 ? remapTouch(data, target) : data;
            if(sendToSocket(viewerControlSockets.get(target) || null, packet)) watches.get(target)?.control(true);
          }
        }
      }
      return sent;
    },
    setRotation(degrees) { rotation = degrees === 90 || degrees === -90 || degrees === 180 ? degrees : 0; },
    key(code) {
      const packet = new ArrayBuffer(14);
      const view = new DataView(packet);
      view.setUint8(0, 0); view.setInt32(2, code); view.setUint32(6, 0); view.setUint32(10, 0);
      viewer.send(packet);
      const up=packet.slice(0);
      new DataView(up).setUint8(1,1);
      viewer.send(up);
    },
    cancelInput() {
      if(!owned||clearing)return;
      clearing=true;
      keyboard?.cleanup();
      keyboard=attachKeyboard(video,viewer);
      for (const [id,point] of pointers)sendTouch(1,point.x,point.y,id);
      pointers.clear();
      if(rightButton)sendScreen(1);
      rightButton=false;
      clearing=false;
    },
    keyboard() {keyboard?.open()},
    text(value) {
      if (!owned || !value) return;
      const encoder = new TextEncoder();
      let chunk = '';
      let size = 0;
      const chunks: string[] = [];
      for (const character of value) {
        const nextSize = encoder.encode(character).byteLength;
        if (size + nextSize > 4096) { chunks.push(chunk); chunk = ''; size = 0; }
        chunk += character;
        size += nextSize;
      }
      if (chunk) chunks.push(chunk);
      for (const part of chunks) {
        const bytes = encoder.encode(part);
        const clipboard = bytes.length>300 || [...part].some(character => {
          const code = character.codePointAt(0) || 0;
          return code < 32 || code > 126;
        });
        const packet = new ArrayBuffer((clipboard ? 14 : 5) + bytes.length);
        const view = new DataView(packet);
        if (clipboard) {
          view.setUint8(0, 9); view.setUint32(1, 0); view.setUint32(5, ++clipboardSequence); view.setUint8(9, 1); view.setUint32(10, bytes.length);
          new Uint8Array(packet, 14).set(bytes);
        } else {
          view.setUint8(0, 1); view.setUint32(1, bytes.length);
          new Uint8Array(packet, 5).set(bytes);
        }
        if (!viewer.send(packet)) return;
      }
    },
    get clientId() {return viewerId},
    get owned() { return owned; },
    get protocol() { return rtcActive?'webrtc':protocol; },
  };
  viewerVideos.set(viewer, video);
  return viewer;
}

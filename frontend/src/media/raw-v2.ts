export interface RawPacket {
  sequence: number;
  configGeneration: number;
  publishedMs: number;
  width: number;
  height: number;
  keyframe: boolean;
  containsConfig: boolean;
  discontinuity: boolean;
  payload: Uint8Array;
}

const HEADER_LENGTH = 32;
const MAX_PACKET_BYTES = 25_165_824;
const ACCESS_UNIT_DELIMITER = Uint8Array.of(0, 0, 1, 9, 240);
const startupTimers = new WeakMap<JMuxerPlayer, number>();
const clocks = new WeakMap<
  JMuxerPlayer,
  { time: number; generation: number; sequence: number; carry: number; average?: number }
>();
const drains = new WeakMap<JMuxerPlayer, { buffer: SourceBuffer; listener: EventListener; source: MediaSource }>();

/** 解析并验证服务端 Raw v2 完整访问单元。 */
export function parseRawPacket(data: ArrayBuffer): RawPacket {
  const bytes = new Uint8Array(data);
  if (bytes.byteLength < HEADER_LENGTH || bytes.byteLength > MAX_PACKET_BYTES) throw new Error('raw-v2-size');
  const view = new DataView(data);
  if (view.getUint32(0) !== 0x53475632 || view.getUint8(4) !== 1 || view.getUint16(6) !== HEADER_LENGTH) {
    throw new Error('raw-v2-header');
  }
  const payloadLength = view.getUint32(28);
  if (HEADER_LENGTH + payloadLength !== bytes.byteLength) throw new Error('raw-v2-payload-length');
  const flags = view.getUint8(5);
  if (flags & ~7) throw new Error('raw-v2-flags');
  return {
    sequence: view.getUint32(8),
    configGeneration: view.getUint32(12),
    publishedMs: Number(view.getBigUint64(16)) / 1000,
    width: view.getUint16(24),
    height: view.getUint16(26),
    keyframe: !!(flags & 1),
    containsConfig: !!(flags & 2),
    discontinuity: !!(flags & 4),
    payload: bytes.subarray(HEADER_LENGTH),
  };
}

/** 比较循环 u32 帧序号，拒绝重复帧和过期帧。 */
export function isNewerSequence(next: number, current: number): boolean {
  const distance = (next - current) >>> 0;
  return distance !== 0 && distance < 0x80000000;
}

/** 将 Raw v2 完整访问单元交给 JMuxer，并避免启动阶段重复喂入过期链。 */
export class RawStartupQueue {
  private frames: RawPacket[] = [];
  private bytes = 0;
  private startedAt = 0;

  /** 加载和探测期间只保留从关键帧开始的一条连续链。 */
  keep(packet: RawPacket): void {
    if (packet.keyframe) {
      this.clear();
      this.startedAt = performance.now();
    }
    const previous = this.frames.at(-1);
    // 完整关键帧已受协议单包上限约束，单独保留最新一张，其他帧共用 4 MiB。
    if (!packet.keyframe || !packet.containsConfig) this.bytes += packet.payload.byteLength;
    if (
      this.bytes > 4_194_304 || this.frames.length >= 24 || performance.now() - this.startedAt > 350 ||
      (!packet.keyframe && (!previous || packet.discontinuity ||
        previous.configGeneration !== packet.configGeneration || (previous.sequence + 1) >>> 0 !== packet.sequence))
    ) {
      this.clear();
      return;
    }
    this.frames.push(packet);
  }

  /** 只有一张完整静止画面时，即使加载缓慢也不能等待下一帧。 */
  current(): RawPacket[] {
    const frames = this.frames;
    const still = frames.length === 1 && frames[0].containsConfig;
    return still || performance.now() - this.startedAt <= 350 ? frames : [];
  }

  /** 将有效启动链交给下一个播放器。 */
  take(): RawPacket[] {
    const frames = this.current();
    this.clear();
    return frames;
  }

  /** MSE 就绪后直接按源时间送帧。 */
  feed(player: JMuxerPlayer | null, video: HTMLVideoElement, packet: RawPacket): void {
    if (player?.mseReady) this.push(player, video, packet);
    else this.keep(packet);
  }

  /** 一次消费启动缓存，并由调用方在缺帧时请求刷新。 */
  flush(player: JMuxerPlayer, video: HTMLVideoElement): boolean {
    if (!player.mseReady) return true;
    const frames = this.take();
    for (const frame of frames) this.push(player, video, frame);
    return frames.length > 0;
  }

  /** 清除启动链及已退役播放器持有的资源。 */
  clear(player?: JMuxerPlayer): void {
    this.frames = [];
    this.bytes = 0;
    this.startedAt = 0;
    if (player) {
      const timer = startupTimers.get(player);
      if (timer !== undefined) clearTimeout(timer);
      startupTimers.delete(player);
      clocks.delete(player);
      const drain = drains.get(player);
      if (drain) drain.buffer.removeEventListener('updateend', drain.listener);
      drains.delete(player);
    }
  }

  private push(player: JMuxerPlayer, video: HTMLVideoElement, packet: RawPacket): void {
    const timer = startupTimers.get(player);
    if (timer !== undefined) clearTimeout(timer);
    startupTimers.delete(player);
    const bytes = new Uint8Array(packet.payload.byteLength + ACCESS_UNIT_DELIMITER.byteLength);
    bytes.set(packet.payload);
    bytes.set(ACCESS_UNIT_DELIMITER, packet.payload.byteLength);
    const duration = sampleDuration(player, packet);
    player.feed({ video: bytes, duration, isLastVideoFrameComplete: true });
    drainAfterAppend(player);
    if (packet.keyframe && video.readyState < 2) {
      const repeat = window.setTimeout(() => {
        startupTimers.delete(player);
        if (video.readyState < 2 && player.mseReady) {
          player.feed({ video: bytes, duration, isLastVideoFrameComplete: true });
          drainAfterAppend(player);
        }
      }, 150);
      startupTimers.set(player, repeat);
    }
  }
}

/** 按服务端发布时间恢复采样间隔，不让 WebSocket 突发改变视频速率。 */
function sampleDuration(player: JMuxerPlayer, packet: RawPacket): number {
  const fallback = player.frameDuration || 33;
  if (player.useServerCadence === false) return fallback;
  const previous = clocks.get(player);
  const current = {
    time: packet.publishedMs,
    generation: packet.configGeneration,
    sequence: packet.sequence,
    carry: 0,
  };
  clocks.set(player, current);
  if (
    !previous ||
    !previous.time ||
    !current.time ||
    packet.discontinuity ||
    previous.generation !== current.generation ||
    (previous.sequence + 1) >>> 0 !== current.sequence
  )
    return fallback;
  const gap = current.time - previous.time;
  if (gap < 0 || gap > Math.max(150, fallback * 2)) return fallback;
  const target = gap + previous.carry;
  const duration = Math.max(5, Math.min(Math.max(120, fallback), target));
  current.carry = Math.max(-25, Math.min(25, target - duration));
  return duration;
}

/** SourceBuffer 忙碌时在 append 完成后清空 JMuxer 等待队列。 */
function drainAfterAppend(player: JMuxerPlayer): void {
  const queue = player.bufferControllers?.video?.queue;
  const source = player.mediaSource;
  const buffer = source?.sourceBuffers[0];
  if (!queue?.length || !source || !buffer?.updating || !player.releaseBuffer || drains.has(player)) return;
  const drain: EventListener = () => {
    drains.delete(player);
    if (player.mediaSource === source && player.mseReady && source.readyState === 'open') {
      player.releaseBuffer?.();
      drainAfterAppend(player);
    }
  };
  drains.set(player, { buffer, listener: drain, source });
  buffer.addEventListener('updateend', drain, { once: true });
}

export interface JMuxerPlayer {
  mseReady: boolean;
  frameDuration?: number;
  useServerCadence?: boolean;
  mediaSource?: MediaSource;
  bufferControllers?: { video?: { queue?: Uint8Array } };
  releaseBuffer?: () => void;
  feed(input: { video: Uint8Array; duration: number; isLastVideoFrameComplete: true }): void;
  destroy(): void;
}

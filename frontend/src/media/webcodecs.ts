import { RawStartupQueue, type RawPacket } from './raw-v2';

/** 从 Annex B 的 SPS 读取 profile、约束位与 level，兼容两种起始码。 */
function codecName(bytes: Uint8Array) {
  for (let i = 3; i + 3 < bytes.length; i++) {
    if (bytes[i - 3] || bytes[i - 2] || bytes[i - 1] !== 1 || (bytes[i] & 31) !== 7) continue;
    return 'avc1.' + Array.from(bytes.subarray(i + 1, i + 4), (n) => n.toString(16).padStart(2, '0')).join('');
  }
}

/** 首帧前保留一条可供软件解码或 MSE 重试的链。 */
export function openDecoder(
  canvas: HTMLCanvasElement,
  onDraw: () => void,
  onError: (reason: string, frames: RawPacket[]) => void,
  requestKeyframe: () => void,
  suspendInput: () => void,
) {
  const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
  const startup = new RawStartupQueue();
  let decoder: VideoDecoder | undefined;
  let closed = false, software = false, drawn = false;
  let version = 0, deadline = 0, startMs = 0, busyFrom = 0;
  let generation: number | undefined;
  const submitted = new Map<number, number>();
  let newest = 0, displayed: number | undefined;
  let decoded = 0, rendered = 0, latency = 0, measured = 0;
  let animation: number | undefined;
  let pending: VideoFrame | undefined;

  /** 用同一媒体时钟比较最新输入与最后绘制帧，静止期间不会随墙钟增长。 */
  function backlog() {
    if (displayed !== undefined) return Math.max(0, Math.round((newest - displayed) / 1000));
  }

  /** 从提交到输出的时间包含解码器内部排队，不包含网络与 Canvas 绘制。 */
  function sample(elapsed: number) {
    const stats = {
      decodeFps: Math.round(decoded * 1000 / elapsed),
      presentFps: Math.round(rendered * 1000 / elapsed),
      decodeMs: measured ? Math.round(latency * 10 / measured) / 10 : undefined,
      backlogMs: backlog(),
    };
    decoded = rendered = latency = measured = 0;
    return stats;
  }

  /** 令旧能力探测、解码输出和计时器一同失效。 */
  function reset() {
    if (drawn && !closed) suspendInput();
    version++;
    clearTimeout(deadline);
    if (animation !== undefined) cancelAnimationFrame(animation);
    animation = undefined;
    pending?.close();
    pending = undefined;
    deadline = busyFrom = 0;
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = undefined;
    submitted.clear();
    displayed = undefined;
    drawn = false;
    startup.clear();
  }

  /** 软件偏好只重试一次。 */
  function failed(reason: string) {
    const replay = startup.take();
    reset();
    if (software || !context) {
      closed = true;
      onError(reason, replay);
      return;
    }
    software = true;
    if (!replay.length) requestKeyframe();
    for (const packet of replay) feed(packet);
  }

  /** 持续积压时重建整条解码链，避免只丢掉被引用的压缩帧。 */
  function decode(packet: RawPacket) {
    if (!decoder) return;
    if (!decoder.decodeQueueSize) busyFrom = performance.now();
    else if (decoder.decodeQueueSize >= 24 || performance.now() - busyFrom > 350) {
      reset();
      if (packet.keyframe) feed(packet);
      else requestKeyframe();
      return;
    }
    try {
      const timestamp = Math.round((packet.publishedMs - startMs) * 1000);
      newest = timestamp;
      if (submitted.size >= 64) submitted.delete(submitted.keys().next().value!);
      submitted.set(timestamp, performance.now());
      decoder.decode(new EncodedVideoChunk({
        type: packet.keyframe ? 'key' : 'delta',
        timestamp,
        data: packet.payload,
      }));
    } catch {
      failed('decode');
    }
  }

  /** 空闲时立即绘制，下一次刷新前只保留最新解码输出，静止后停止调度。 */
  function draw(frame: VideoFrame) {
    try {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
        canvas.dispatchEvent(new Event('resize'));
      }
      context!.drawImage(frame, 0, 0);
      displayed = frame.timestamp;
      rendered++;
      if (!drawn) {
        drawn = true;
        clearTimeout(deadline);
        deadline = 0;
        startup.clear();
      }
      animation = requestAnimationFrame(() => {
        animation = undefined;
        const latest = pending;
        pending = undefined;
        if (latest) draw(latest);
      });
      onDraw();
    } catch {
      failed('draw');
    } finally {
      frame.close();
    }
  }

  /** 探测与解码使用相同配置，不传 description 以接收 Annex B。 */
  async function configure(codec: string, token: number) {
    const config: VideoDecoderConfig = {
      codec, optimizeForLatency: true,
      hardwareAcceleration: software ? 'prefer-software' : 'no-preference',
    };
    try {
      const support = await VideoDecoder.isConfigSupported(config);
      if (token !== version) return;
      if (!support.supported) return failed('unsupported');
      const frames = startup.current();
      if (!frames.length) return failed('startup_queue');
      startMs = frames[0].publishedMs;
      decoder = new VideoDecoder({
        // Only decoded frames may be superseded. Keep the H.264 reference chain intact.
        output(frame) {
          if (token !== version) return frame.close();
          decoded++;
          const start = submitted.get(frame.timestamp);
          if (start !== undefined) {
            latency += performance.now() - start;
            measured++;
            submitted.delete(frame.timestamp);
          }
          if (animation === undefined) return draw(frame);
          pending?.close();
          pending = frame;
        },
        // Ignore a late error from an abandoned decoder.
        error() {
          if (token === version) failed('decoder');
        },
      });
      decoder.configure(config);
      for (const packet of frames) {
        if (token !== version) break;
        decode(packet);
      }
    } catch {
      if (token === version) failed('configure');
    }
  }

  /** 仅从关键帧开始，静止画面出图后不按无包时长判错。 */
  function feed(packet: RawPacket) {
    if (closed) return;
    if (packet.configGeneration !== generation || packet.discontinuity) reset();
    generation = packet.configGeneration;
    if (!drawn) startup.keep(packet);
    if (decoder) return decode(packet);
    if (deadline || !packet.keyframe) return;
    const codec = codecName(packet.payload);
    if (!codec || !context) return failed('configuration');
    deadline = window.setTimeout(() => failed('first_frame_timeout'), 2000);
    void configure(codec, version);
  }

  return {
    feed, reset, sample,
    /** RTC 使用累积计数与同一时间窗的网络统计做差。 */
    totals() {
      return { framesDecoded: decoded, framesRendered: rendered, backlogMs: backlog(),
        totalDecodeTime: measured === decoded ? latency / 1000 : undefined };
    },
    /** 停止后不能再向旧画面写入。 */
    close() {
      closed = true;
      reset();
    },
  };
}

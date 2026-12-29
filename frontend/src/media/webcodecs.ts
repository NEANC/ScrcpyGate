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
  const context = canvas.getContext('2d', { alpha: false });
  const startup = new RawStartupQueue();
  let decoder: VideoDecoder | undefined;
  let closed = false, software = false, drawn = false;
  let version = 0, deadline = 0, startMs = 0, busyFrom = 0;
  let generation: number | undefined;

  /** 令旧能力探测、解码输出和计时器一同失效。 */
  function reset() {
    if (drawn && !closed) suspendInput();
    version++;
    clearTimeout(deadline);
    deadline = busyFrom = 0;
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = undefined;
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
      decoder.decode(new EncodedVideoChunk({
        type: packet.keyframe ? 'key' : 'delta',
        timestamp: Math.round((packet.publishedMs - startMs) * 1000),
        data: packet.payload,
      }));
    } catch {
      failed('decode');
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
      if (!frames.length) {
        reset();
        requestKeyframe();
        return;
      }
      startMs = frames[0].publishedMs;
      decoder = new VideoDecoder({
        // Draw immediately and close every output, including retired generations.
        output(frame) {
          try {
            if (token !== version) return;
            if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
              canvas.dispatchEvent(new Event('resize'));
            }
            context!.drawImage(frame, 0, 0);
            if (!drawn) {
              drawn = true;
              clearTimeout(deadline);
              deadline = 0;
              startup.clear();
            }
            onDraw();
          } catch {
            failed('draw');
          } finally {
            frame.close();
          }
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
    feed, reset,
    /** 停止后不能再向旧画面写入。 */
    close() {
      closed = true;
      reset();
    },
  };
}

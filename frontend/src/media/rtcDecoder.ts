import { openDecoder } from './webcodecs';

interface EncodedFrame {
  epoch: number;
  data: ArrayBuffer;
  timestamp: number;
  keyframe: boolean;
}

interface LegacyReceiver extends RTCRtpReceiver {
  createEncodedStreams(): {
    readable: ReadableStream<RTCEncodedVideoFrame>;
    writable: WritableStream<RTCEncodedVideoFrame>;
  };
}

/** 用 WebRTC 已组装的 H.264 访问单元驱动同一个 WebCodecs 解码器。 */
export function openRtcDecoder(
  receiver: RTCRtpReceiver,
  canvas: HTMLCanvasElement,
  draw: () => void,
  fallback: (reason: string) => void,
  suspend: () => void,
  legacy?: AbortSignal,
) {
  const worker = legacy ? undefined : new Worker(new URL('./rtc.worker.ts', import.meta.url), { type: 'module' });
  let stopped = false;
  let epoch = 0, sequence = 0, ticks = 0;
  let lastTimestamp: number | undefined;
  const decoder = openDecoder(canvas, draw, fallback, request, suspend);

  /** 只向当前接收器请求新关键帧，不重建信令连接。 */
  function request() {
    epoch++;
    worker?.postMessage(epoch);
  }

  /** 两种浏览器接口都按相同规则处理 RTP 时钟和关键帧。 */
  function feed(frame: EncodedFrame | null) {
    if (stopped) return;
    if (!frame) return fallback('transform');
    if (frame.epoch !== epoch) return;
    // Signed deltas preserve the RTP clock across its 32-bit wrap.
    if (lastTimestamp !== undefined) ticks += (frame.timestamp - lastTimestamp) | 0;
    lastTimestamp = frame.timestamp;
    decoder.feed({
      sequence: ++sequence, configGeneration: epoch, publishedMs: ticks / 90,
      keyframe: frame.keyframe, containsConfig: frame.keyframe, discontinuity: false,
      width: 0, height: 0, payload: new Uint8Array(frame.data),
    });
  }
  try {
    if (worker) {
      worker.onmessage = ({ data }: MessageEvent<EncodedFrame | null>) => feed(data);
      worker.onerror = event => {
        event.preventDefault();
        fallback('transform');
      };
      receiver.transform = new RTCRtpScriptTransform(worker);
    } else {
      const { readable, writable } = (receiver as LegacyReceiver).createEncodedStreams();
      const route = new TransformStream<RTCEncodedVideoFrame, RTCEncodedVideoFrame>({
        // In legacy Chromium the streams cannot be detached. Pass through after fallback.
        transform(frame, output) {
          if (stopped) return output.enqueue(frame);
          feed({ data: frame.data, epoch, timestamp: frame.timestamp, keyframe: frame.type === 'key' });
        },
      });
      void readable.pipeThrough(route).pipeTo(writable, { signal: legacy }).catch(() => {
        if (!stopped) fallback('transform');
      });
    }
  } catch (error) {
    worker?.terminate();
    decoder.close();
    throw error;
  }
  return {
    canvas,
    /** 使用实际的 WebCodecs 计数，原生视频轨道没有参与解码。 */
    stats() {
      return { framesReceived: sequence, ...decoder.totals() };
    },
    /** 中断前的解码输出和未绘制帧一并失效。 */
    refresh() {
      decoder.reset();
      request();
    },
    /** 解除拦截后浏览器可在同一条轨道继续解码。 */
    close() {
      stopped = true;
      decoder.close();
      if (worker) {
        worker.onmessage = worker.onerror = null;
        worker.terminate();
        receiver.transform = null;
      }
    },
  };
}

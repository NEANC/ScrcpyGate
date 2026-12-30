// The transform lives in a dedicated worker. Transfer ownership of each Annex B buffer.
interface TransformEvent extends Event {
  transformer: {
    readable: ReadableStream<RTCEncodedVideoFrame>;
    sendKeyFrameRequest(): Promise<void>;
  };
}

/** 恢复时给后续帧打上新标记，已排队的旧帧不能重新激活控制。 */
function receive({ transformer }: TransformEvent) {
  let epoch = 0;
  self.onmessage = ({ data }) => {
    epoch = data;
    void transformer.sendKeyFrameRequest().catch(() => {});
  };
  void transformer.readable.pipeTo(new WritableStream<RTCEncodedVideoFrame>({
    // RTP video timestamps use a 90 kHz clock.
    write(frame) {
      const data = frame.data;
      if (!data.byteLength) return;
      const timestamp = frame.getMetadata().rtpTimestamp ?? frame.timestamp;
      self.postMessage({ epoch, data, timestamp, keyframe: frame.type === 'key' }, { transfer: [data] });
    },
  })).catch(() => self.postMessage(null));
}

self.addEventListener('rtctransform', receive as EventListener);

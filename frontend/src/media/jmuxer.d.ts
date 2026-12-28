declare module 'jmuxer' {
  interface JMuxerOptions {
    node: HTMLVideoElement;
    mode: 'video';
    flushingTime: number;
    fps: number;
    videoCodec: string;
    clearBuffer: boolean;
    onReady?: () => void;
  }
  export default class JMuxer {
    mseReady: boolean;
    frameDuration: number;
    constructor(options: JMuxerOptions);
    feed(input: { video: Uint8Array; duration: number; isLastVideoFrameComplete: true }): void;
    destroy(): void;
  }
}

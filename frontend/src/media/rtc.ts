import { openRtcDecoder } from './rtcDecoder';

interface Sample {
  id: string;
  ssrc: number;
  timestamp: number;
  bytesReceived: number;
  framesReceived: number;
  framesDecoded: number;
  framesRendered?: number;
  backlogMs?: number;
  totalDecodeTime?: number;
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  jitter?: number;
  nackCount?: number;
  packetsReceived: number;
  packetsLost: number;
  mid?: string;
}
interface Feedback {
  backlogMs?: number;
  received: number;
  lost: number;
  rttMs?: number;
  jitterMs?: number;
  nack?: number;
}
interface Hooks {
  send: (message: Record<string, unknown>) => void;
  fallback: (reason: string) => void;
  suspend: () => void;
  canvas?: HTMLCanvasElement;
  show: (canvas?: HTMLCanvasElement) => void;
  draw?: () => void;
  stats: (metrics: Record<string, unknown>) => void;
}

// Pick only the transceiver's video, including WebKit reports that omit mid.
export function inboundVideo(report: RTCStatsReport, mid: string | null) {
  const candidates: Sample[] = [];
  report.forEach((item) => {
    if (
      item.type === 'inbound-rtp' &&
      (item.kind ?? item.mediaType) === 'video' &&
      (!mid || !item.mid || item.mid === mid)
    )
      candidates.push(item);
  });
  return candidates.find((s) => s.mid === mid) ?? (candidates.length === 1 ? candidates[0] : undefined);
}

/** 不跨流或计数器重置推算速率，浏览器缺失的指标留空。 */
function delta(now?: number, before?: number) {
  if (now !== undefined && before !== undefined && now >= before) return now - before;
}

/** WebRTC 的累计时间以秒为单位，按本次采样的实际帧数取平均。 */
function averageMs(seconds?: number, count?: number) {
  if (seconds !== undefined && count && count > 0) return Math.round(seconds * 10000 / count) / 10;
}

/** 浏览器播放质量计数包含被丢弃的帧。 */
export function presented(video: HTMLVideoElement) {
  const quality = video.getVideoPlaybackQuality?.();
  if (quality) return quality.totalVideoFrames - quality.droppedVideoFrames;
}

// Count evidence across distinct polls. A static Android screen may have no packets for minutes.
export function decodeHealth() {
  let previous: Sample | undefined;
  let stalls = 0,
    started = 0,
    lastBurst = 0,
    sparse = 0,
    firstFrame = 0,
    lastFrame = 0;
  return (next: Sample) => {
    const last = previous;
    previous = next;
    const ms = next.timestamp - (last?.timestamp ?? 0);
    if (
      !last ||
      last.id !== next.id ||
      last.ssrc !== next.ssrc ||
      ms <= 0 ||
      ms > 2500 ||
      next.bytesReceived < last.bytesReceived ||
      next.framesDecoded < last.framesDecoded ||
      next.packetsReceived < last.packetsReceived
    ) {
      sparse = stalls = 0;
      return;
    }
    const bytes = next.bytesReceived - last.bytesReceived;
    const decoded = next.framesDecoded - last.framesDecoded;
    const frame = next.framesReceived > last.framesReceived;
    const now = next.timestamp;
    if (now - lastBurst > 4500) stalls = 0;
    if (now - lastFrame > 7500) sparse = 0;
    if (decoded !== 0) sparse = stalls = 0;
    else {
      if (frame) {
        if (!sparse++) firstFrame = now;
        lastFrame = now;
      }
      if (bytes >= 512 || frame) {
        if (!stalls++) started = last.timestamp;
        lastBurst = now;
      }
    }
    const received = next.packetsReceived - last.packetsReceived;
    const lost = Math.max(0, next.packetsLost - last.packetsLost);
    const decodeFps = Number.isFinite(decoded) ? Math.round((decoded * 1000) / ms) : undefined;
    const rx = delta(next.framesReceived, last.framesReceived);
    const shown = delta(next.framesRendered, last.framesRendered);
    const bufferMs = averageMs(delta(next.jitterBufferDelay, last.jitterBufferDelay),
      delta(next.jitterBufferEmittedCount, last.jitterBufferEmittedCount));
    return {
      kbps: Math.round((bytes * 8) / ms),
      fps: decodeFps,
      rxFps: rx === undefined ? undefined : Math.round(rx * 1000 / ms),
      decodeFps,
      presentFps: shown === undefined ? undefined : Math.round(shown * 1000 / ms),
      decodeMs: averageMs(delta(next.totalDecodeTime, last.totalDecodeTime), decoded),
      bufferMs,
      // Native video exposes jitter-buffer residence time, not the last frame submitted to the decoder.
      backlogMs: frame ? next.backlogMs ?? bufferMs : undefined,
      received, lost,
      jitterMs: next.jitter !== undefined && next.jitter >= 0 && Number.isFinite(next.jitter)
        ? next.jitter * 1000 : undefined,
      nack: delta(next.nackCount, last.nackCount),
      lossPct: received + lost ? Math.round(10000 * lost / (received + lost)) / 100 : undefined,
      stalled:
        (stalls >= 3 && now - started >= 3000 && lastBurst === now) ||
        (sparse >= 4 && now - firstFrame >= 14000 && frame),
    };
  };
}

// Negotiate a single receive-only H.264 stream. Keep MSE visible until decoding succeeds.
export function openReceiver(probe: HTMLVideoElement, hooks: Hooks) {
  const codecs = window.RTCRtpReceiver?.getCapabilities?.('video')?.codecs.filter(
    (c) => c.mimeType.toLowerCase() === 'video/h264' && /packetization-mode=1/.test(c.sdpFmtpLine || ''),
  );
  if (!codecs?.length || !window.RTCPeerConnection) {
    hooks.fallback('unsupported');
    return;
  }
  let pc: RTCPeerConnection;
  // Chromium versions predating RTCRtpScriptTransform require opt-in at construction.
  const legacy = hooks.canvas && typeof RTCRtpScriptTransform !== 'function' &&
    'createEncodedStreams' in (RTCRtpReceiver.prototype ?? {}) ? new AbortController() : undefined;
  try {
    const config: RTCConfiguration & { encodedInsertableStreams?: boolean } = { iceServers: [] };
    if (legacy) config.encodedInsertableStreams = true;
    pc = new RTCPeerConnection(config);
  } catch {
    hooks.fallback('unavailable');
    return;
  }
  probe.playsInline = probe.muted = true;
  let closed = false,
    playing = false,
    connected = false,
    restarted = false,
    restarting = false,
    restartAnswered = false;
  let pending = false,
    lastFeedback = 0,
    generation = 0;
  let feedback: Feedback | undefined;
  let observe = decodeHealth();
  let transceiver: RTCRtpTransceiver;
  let direct: ReturnType<typeof openRtcDecoder> | undefined;
  let directReady = false, directTimeout = 0;
  let decoderFallback: string | undefined;
  let interval = 0,
    disconnect = 0,
    recovery = 0,
    probeEpoch = 0,
    frame = 0,
    loaded = 0,
    statsTimeout = 0;
  let finishIce: (() => void) | undefined;
  const startup = window.setTimeout(() => fail('startup_timeout'), 6000);

  // Stop waiting for the first frame without detaching the only decoded image.
  function stopProbe() {
    probeEpoch++;
    if (frame) probe.cancelVideoFrameCallback?.(frame);
    frame = 0;
    clearTimeout(loaded);
    probe.onplaying = probe.onloadeddata = null;
  }

  // Close without ever echoing a server-originated fallback.
  function close() {
    if (closed) return;
    closed = true;
    finishIce?.();
    clearTimeout(startup);
    clearTimeout(disconnect);
    clearTimeout(recovery);
    clearTimeout(statsTimeout);
    clearInterval(interval);
    document.removeEventListener('visibilitychange', reset);
    stopProbe();
    stopDirect();
    legacy?.abort();
    probe.srcObject = null;
    pc.onconnectionstatechange = pc.ontrack = null;
    pc.close();
  }

  // Report just the first failure, even when the peer and its track fail together.
  function fail(reason: string) {
    if (closed) return;
    if (playing && !recovery) hooks.suspend();
    close();
    hooks.fallback(reason);
  }

  // Keep a single deadline even if ICE oscillates between connecting and connected.
  function suspend() {
    if (recovery) return;
    hooks.suspend();
    recovery = window.setTimeout(() => fail('recovery_timeout'), 1950);
  }

  // A connected peer can still display the image from before the interruption.
  function resumeFrame() {
    if (closed || !recovery || restarting || pc.connectionState !== 'connected') return;
    clearTimeout(recovery);
    recovery = 0;
    stopProbe();
    hooks.show(direct?.canvas);
  }

  // Request a current image after a transport recovery or confirmed decoder stall.
  function refresh() {
    reset();
    stopProbe();
    const epoch = probeEpoch;
    if (direct) {
      directReady = false;
      direct.refresh();
    } else frame = probe.requestVideoFrameCallback?.(() => {
      if (epoch === probeEpoch) resumeFrame();
    }) ?? 0;
    hooks.send({ type: 'rtc_refresh' });
    void poll();
  }

  // Earlier samples cannot establish a stall across tab suspension or an ICE restart.
  function reset() {
    generation++;
    pending = false;
    clearTimeout(statsTimeout);
    observe = decodeHealth();
    feedback = undefined;
  }

  // Bound every read. Missing statistics alone do not imply a decoder failure.
  async function poll() {
    if (pending || closed || document.hidden || restarting || pc.connectionState !== 'connected') return;
    pending = true;
    const stamp = ++generation;
    statsTimeout = window.setTimeout(() => {
      generation++;
      pending = false;
    }, 1500);
    try {
      const report = await pc.getStats();
      if (closed || stamp !== generation) return;
      const row = inboundVideo(report, transceiver.mid);
      feedback = undefined;
      if (!row) return;
      const data = observe({ ...row, framesRendered: row.framesRendered ?? presented(probe), ...direct?.stats() });
      if (!data) return;
      let rttMs: number | undefined;
      let selected: string | undefined;
      report.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) selected = r.selectedCandidatePairId;
      });
      report.forEach((r) => {
        if (
          r.type === 'candidate-pair' &&
          (selected ? r.id === selected : r.nominated && r.state === 'succeeded') &&
          Number.isFinite(r.currentRoundTripTime)
        ) {
          rttMs = Math.round(r.currentRoundTripTime * 1000);
        }
      });
      if (data.received + data.lost > 0) {
        const { received, lost, jitterMs, nack, backlogMs } = data;
        feedback = { received, lost, rttMs, jitterMs: jitterMs === undefined ? undefined : Math.round(jitterMs), nack,
          backlogMs: backlogMs === undefined ? undefined : Math.round(backlogMs) };
        lastFeedback = performance.now();
      }
      hooks.stats({ ...data, rttMs, protocol: 'webrtc',
        width: direct?.canvas.width ?? probe.videoWidth, height: direct?.canvas.height ?? probe.videoHeight });
      if (recovery && !direct && !frame && data.fps) resumeFrame();
      if (data.stalled && !recovery) {
        suspend();
        refresh();
      }
    } catch {
      /* Restricted browsers can disable statistics while still decoding. */
    } finally {
      if (stamp === generation) {
        clearTimeout(statsTimeout);
        pending = false;
      }
    }
  }

  /** 销毁旧解码链，保留原生轨道以便接管。 */
  function stopDirect() {
    clearTimeout(directTimeout);
    direct?.close();
    direct = undefined;
  }

  /** 直解不可用时先尝试同一条 WebRTC 轨道，再由接收器超时机制回退 WS。 */
  function useVideo(reason: string) {
    if (closed) return;
    decoderFallback = reason;
    stopDirect();
    if (playing) {
      suspend();
      refresh();
    } else present();
  }

  // A receiver without a frame callback still has to prove it has a current image.
  function present() {
    if (closed || playing || pc.connectionState !== 'connected' || !probe.srcObject) return;
    if (direct ? !directReady : probe.readyState < 2 || !probe.videoWidth || !probe.videoHeight) return;
    playing = true;
    clearTimeout(directTimeout);
    clearTimeout(startup);
    stopProbe();
    hooks.show(direct?.canvas);
    if (closed) return;
    hooks.send({ type: 'rtc_playing' });
    document.addEventListener('visibilitychange', reset);
    interval = window.setInterval(poll, 1000);
    void poll();
  }

  /** 接收器一创建就绑定编码帧，避免协商期间浏览器已将帧送到原生解码器。 */
  function attachDecoder(target: RTCRtpReceiver) {
    if (!hooks.canvas) return;
    if (!legacy && (typeof RTCRtpScriptTransform !== 'function' || !('transform' in target))) {
      decoderFallback = 'unsupported';
      return;
    }
    try {
      direct = openRtcDecoder(target, hooks.canvas, () => {
        directReady = true;
        if (!playing) present();
        else if (recovery) resumeFrame();
        else hooks.draw?.();
      }, useVideo, () => { if (playing) suspend(); }, legacy?.signal);
    } catch {
      useVideo('transform');
    }
  }

  pc.ontrack = (event) => {
    if (closed || playing || event.track.kind !== 'video' || probe.srcObject) return;
    if (direct) directTimeout = window.setTimeout(() => useVideo('first_frame_timeout'), 3500);
    try {
      probe.onloadeddata = probe.onplaying = () => {
        clearTimeout(loaded);
        loaded = window.setTimeout(present, 120);
      };
      frame = probe.requestVideoFrameCallback?.(present) ?? 0;
      probe.srcObject = event.streams[0] ?? new MediaStream([event.track]);
      void probe.play().catch(() => {
        if (!playing) fail('autoplay');
      });
    } catch {
      fail('track_failed');
    }
  };

  // Wait briefly for host candidates. Closing a viewer also resolves a pending gather.
  async function offer(restart = false) {
    try {
      if (!restart) {
        transceiver = pc.addTransceiver('video', { direction: 'recvonly' });
        attachDecoder(transceiver.receiver);
        transceiver.setCodecPreferences(codecs!);
      }
      const offer = await pc.createOffer(restart ? { iceRestart: true } : undefined);
      if (closed) return;
      await pc.setLocalDescription(offer);
      if (closed) return;
      if (pc.iceGatheringState !== 'complete')
        await new Promise<void>((resolve) => {
          const timeout = window.setTimeout(done, 900);
          let grace = 0;
          // Resolve once on completion, timeout or disposal.
          function done() {
            clearTimeout(timeout);
            clearTimeout(grace);
            finishIce = undefined;
            pc.onicecandidate = pc.onicegatheringstatechange = null;
            resolve();
          }
          // Give other interfaces a grace period after the first usable candidate.
          function check() {
            if (pc.iceGatheringState === 'complete') done();
            else if (!grace && /a=candidate:.+ typ host\b/.test(pc.localDescription?.sdp || ''))
              grace = window.setTimeout(done, 100);
          }
          finishIce = done;
          pc.onicecandidate = pc.onicegatheringstatechange = check;
          check();
        });
      if (!closed) hooks.send({ type: 'rtc_offer', sdp: pc.localDescription?.sdp, restart });
    } catch {
      fail('offer_failed');
    }
  }

  // The old ICE pair can reconnect before the restart answer arrives.
  function recover() {
    if (!restarting || !restartAnswered || pc.connectionState !== 'connected' || pc.signalingState !== 'stable') return;
    restarting = false;
    clearTimeout(disconnect);
    refresh();
  }
  pc.onconnectionstatechange = () => {
    if (closed) return;
    if (pc.connectionState === 'failed') return fail('failed');
    if (restarting) {
      recover();
      return;
    }
    clearTimeout(disconnect);
    if (pc.connectionState === 'connected' && !connected) {
      connected = true;
      hooks.send({ type: 'rtc_connected' });
      if (!playing) present();
    }
    if (pc.connectionState === 'connected' && recovery) return refresh();
    if (pc.connectionState !== 'disconnected') return;
    // WS still owns the picture before takeover. Abandon the disconnected candidate.
    if (!playing) return fail('disconnected');
    stopProbe();
    reset();
    suspend();
    if (restarted) return;
    disconnect = window.setTimeout(() => {
      if (closed || pc.connectionState === 'connected') return;
      restarted = restarting = true;
      void offer(true);
    }, 450);
  };
  void offer();
  return {
    close,
    /** 即使原生轨道也未出图，仍可读取本轮直解失败原因。 */
    get decoderFallback() {
      return decoderFallback;
    },
    // Ignore delayed signaling from the pre-restart offer.
    async answer(sdp: string, restart: boolean) {
      if (closed || restart !== restarting) return;
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp });
        if (closed || !restart) return;
        restartAnswered = true;
        recover();
      } catch {
        fail('answer_failed');
      }
    },
    // Never double-count an earlier loss interval in successive rate probes.
    feedback() {
      const sample = feedback;
      feedback = undefined;
      return performance.now() - lastFeedback < 2000 ? sample : undefined;
    },
  };
}

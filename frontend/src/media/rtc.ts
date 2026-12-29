interface Sample {
  id: string;
  ssrc: number;
  timestamp: number;
  bytesReceived: number;
  framesReceived: number;
  framesDecoded: number;
  packetsReceived: number;
  packetsLost: number;
  mid?: string;
}
interface Feedback {
  received: number;
  lost: number;
  rttMs?: number;
}
interface Hooks {
  send: (message: Record<string, unknown>) => void;
  fallback: (reason: string) => void;
  suspend: () => void;
  show: () => void;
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
    return {
      kbps: Math.round((bytes * 8) / ms),
      fps: Number.isFinite(decoded) ? Math.round((decoded * 1000) / ms) : undefined,
      received: next.packetsReceived - last.packetsReceived,
      lost: Math.max(0, next.packetsLost - last.packetsLost),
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
  try {
    pc = new RTCPeerConnection({ iceServers: [] });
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
  let receiver: RTCRtpTransceiver;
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
    hooks.show();
  }

  // Request a current image after a transport recovery or confirmed decoder stall.
  function refresh() {
    reset();
    stopProbe();
    const epoch = probeEpoch;
    frame = probe.requestVideoFrameCallback?.(() => {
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
      const row = inboundVideo(report, receiver.mid);
      if (!row) return;
      const data = observe(row);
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
        feedback = { received: data.received, lost: data.lost, rttMs };
        lastFeedback = performance.now();
      }
      hooks.stats({ ...data, rttMs, protocol: 'webrtc' });
      if (recovery && !frame && data.fps) resumeFrame();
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

  // A receiver without a frame callback still has to prove it has a current image.
  function present() {
    if (closed || playing || pc.connectionState !== 'connected' || probe.readyState < 2 ||
        !probe.videoWidth || !probe.videoHeight || !probe.srcObject)
      return;
    playing = true;
    clearTimeout(startup);
    stopProbe();
    hooks.show();
    if (closed) return;
    hooks.send({ type: 'rtc_playing' });
    document.addEventListener('visibilitychange', reset);
    interval = window.setInterval(poll, 1000);
    void poll();
  }
  pc.ontrack = (event) => {
    if (closed || playing || event.track.kind !== 'video' || probe.srcObject) return;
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
        receiver = pc.addTransceiver('video', { direction: 'recvonly' });
        receiver.setCodecPreferences(codecs!);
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

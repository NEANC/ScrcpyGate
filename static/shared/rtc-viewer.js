/* One viewer is bound to one authenticated WebSocket. Keep MSE live until
 * the new receiver has a decoded current frame. No timed media FIFO. */
(function (root) {
  'use strict';
  var STALL_MIN_MS = 3000;
  var STALL_MIN_SAMPLES = 3;
  var STALL_QUIET_LIMIT_MS = 4500;
  var STATS_POLL_MS = 1000;
  var STALL_MAX_SAMPLE_GAP_MS = 2500;
  var STALL_MIN_BYTES = 512;
  // A slower decision needs stronger evidence: several distinct polls with
  // *complete frames*, not just intermittent packets, over a longer span.
  var SPARSE_MIN_SAMPLES = 4;
  var SPARSE_MIN_MS = 14000;
  var SPARSE_MAX_GAP_MS = 7500;
  var STATS_MISSED_POLLS = 3;
  var STATS_READ_TIMEOUT_MS = 1500;
  var RECEIVER_RETRY_POLLS = 5;
  var RECEIVER_PROBE_DELTAS = 2;
  // One baseline and two fresh reports, even at the slowest accepted cadence.
  var RECEIVER_PROBE_POLLS = 1 + STATS_MISSED_POLLS * RECEIVER_PROBE_DELTAS;

  function freshStatsTrack() { return {previous: new Map(), key: null, misses: 0, pollAt: null}; }

  function supported() {
    try {
      return root.sessionStorage.getItem('sg.webrtc') !== '0' && !!root.RTCPeerConnection &&
        !!root.RTCRtpReceiver && !!root.RTCRtpReceiver.getCapabilities &&
        !!root.HTMLVideoElement.prototype.requestVideoFrameCallback;
    } catch (_) { return false; }
  }
  // Chrome may initialize its media stack synchronously. Try an idle slot
  // before the click. No ICE, media or SDP before the authorized hello.
  var spare = null, preparations = 0;
  function discard() {
    preparations++;
    if (!spare) return;
    root.clearTimeout(spare.timer);
    if (spare.pc) spare.pc.close();
    spare = null;
  }
  function warm(id) {
    if (!root.requestIdleCallback || !supported()) return;
    var generation = preparations;
    root.requestIdleCallback(function () {
      if (generation === preparations && !root.document.hidden && !spare) prepare(id);
    });
  }
  function prepare(id) {
    if (spare && spare.id === id && supported()) return;
    discard();
    if (!supported()) return;
    var slot = spare = {id: id, pc: null};
    slot.timer = root.setTimeout(function () {
      if (spare !== slot) return;
      try { slot.pc = new root.RTCPeerConnection({iceServers: []}); }
      catch (_) { spare = null; return; }
      slot.timer = root.setTimeout(function () { if (spare === slot) discard(); }, 15000);
    }, 30);
  }
  function take(id) {
    var pc = null;
    if (spare && spare.id === id) {
      pc = spare.pc;
      spare.pc = null;
    }
    discard();
    return pc || new root.RTCPeerConnection({iceServers: []});
  }
  function create(opts) {
    var pc = take(opts.deviceId);
    var requested = false;
    var probe = root.document.createElement('video');
    probe.muted = true;
    probe.playsInline = true;
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;opacity:0;pointer-events:none;';
    var closed = false, active = false, disconnected = 0, callback = null, statsTimer = 0;
    var videoTrack = null, revealTimer = null;
    var statsReceiver = null, trackMid = null, useReceiver = false;
    var statsTrack = freshStatsTrack(), statsHealth = null, statsPending = false, finishIce = null;
    var receiverProbe = null, receiverRetry = 0, receiverProbePolls = 0, receiverProbeDeltas = 0;
    var pendingStatsReads = new Set(), cancelStatsRead = null;
    var refreshSent = false;
    var stallAt = null, lastIngressAt = null, ingressSamples = 0, visibilityChanged = false;
    var sparseAt = null, lastFrameAt = null, sparseSamples = 0;
    var timer = root.setTimeout(function () { fallback('startup_timeout'); }, 6000);
    function valid() { return !closed && opts.current(); }
    function clearProbe() {
      if (revealTimer !== null) root.clearTimeout(revealTimer);
      if (callback !== null && probe.cancelVideoFrameCallback) probe.cancelVideoFrameCallback(callback);
      revealTimer = callback = null;
      probe.removeEventListener('loadeddata', scheduleReveal);
      probe.removeEventListener('playing', scheduleReveal);
    }
    function showFrame() {
      if (!valid() || active || !probe.videoWidth || !probe.videoHeight || probe.readyState < 2) return;
      clearProbe();
      root.clearTimeout(timer);
      active = true;
      try {
        opts.present(probe);
        if (!valid()) return;
        opts.send({type: 'rtc_playing'});
        root.document.addEventListener('visibilitychange', resetForVisibility);
        statsTimer = root.setInterval(sample, STATS_POLL_MS);
        sample();
      } catch (_) { fallback('attach_failed'); }
    }
    // Some renderers suppress frame callbacks on an invisible probe. A
    // loaded current picture (not metadata) is enough after a short grace.
    function scheduleReveal() {
      if (!valid() || active || revealTimer !== null || probe.readyState < 2) return;
      revealTimer = root.setTimeout(function () {
        revealTimer = null;
        showFrame();
      }, 80);
    }
    function close() {
      if (closed) return;
      closed = true;
      root.clearTimeout(timer);
      root.clearTimeout(disconnected);
      root.clearTimeout(restartTimer);
      root.clearInterval(statsTimer);
      if (cancelStatsRead) cancelStatsRead(null);
      root.document.removeEventListener('visibilitychange', resetForVisibility);
      if (finishIce) finishIce();
      clearProbe();
      pc.onconnectionstatechange = pc.ontrack = null;
      if (videoTrack) videoTrack.onended = null;
      pc.close();
      probe.srcObject = null;
      if (probe.parentNode) probe.parentNode.removeChild(probe);
    }
    function fallback(reason) {
      if (!valid()) return;
      close();
      opts.fallback(reason, active);
    }
    function resetStall() {
      stallAt = lastIngressAt = null;
      ingressSamples = 0;
      sparseAt = lastFrameAt = null;
      sparseSamples = 0;
    }
    function resetEpoch() {
      refreshSent = false;
      resetStall();
    }
    function resetForVisibility() {
      resetEpoch();
      visibilityChanged = true;
    }
    function decoderStalled(b, checkStall) {
      if (!checkStall || !b.continuous || b.frames !== 0) {
        resetStall();
        return false;
      }
      var now = b.r.timestamp, receivedFrames = b.r.framesReceived - b.last.framesReceived;
      if (receivedFrames > 0 && Number.isFinite(receivedFrames)) {
        if (lastFrameAt === null || now - lastFrameAt > SPARSE_MAX_GAP_MS) {
          sparseAt = now;
          sparseSamples = 0;
        }
        lastFrameAt = now;
        sparseSamples = Math.min(SPARSE_MIN_SAMPLES, sparseSamples + 1);
        if (sparseSamples >= SPARSE_MIN_SAMPLES && now - sparseAt >= SPARSE_MIN_MS) return true;
      }
      if (lastIngressAt !== null && now - lastIngressAt > STALL_QUIET_LIMIT_MS) {
        stallAt = lastIngressAt = null;
        ingressSamples = 0;
      }
      // A quiet poll neither confirms nor disproves failure. Require repeat
      // payload bursts or received frames, not elapsed time or tiny packets.
      if (b.bytes < STALL_MIN_BYTES && !(Number.isFinite(receivedFrames) && receivedFrames > 0)) return false;
      if (stallAt === null) stallAt = b.last.timestamp;
      lastIngressAt = now;
      ingressSamples = Math.min(STALL_MIN_SAMPLES, ingressSamples + 1);
      return ingressSamples >= STALL_MIN_SAMPLES && now - stallAt >= STALL_MIN_MS;
    }
    function sameSnapshot(a, b) {
      return a && b && a.timestamp === b.timestamp && a.framesDecoded === b.framesDecoded &&
        a.framesReceived === b.framesReceived && a.bytesReceived === b.bytesReceived &&
        a.packetsReceived === b.packetsReceived && a.packetsLost === b.packetsLost;
    }
    // An RTCStatsReport can contain retired SSRCs alongside the current one.
    // Keep one snapshot per source. Select once by fresh progress, not lifetime
    // totals or map order. Ties retain the active SSRC.
    function selectInbound(stats, track) {
      var now = root.performance ? root.performance.now() : Date.now();
      var first = track.pollAt === null;
      var gap = !first && (now < track.pollAt || now - track.pollAt > STALL_MAX_SAMPLE_GAP_MS);
      track.pollAt = now;
      var next = new Map(), best = null, usable = false, invalidActive = false;
      if (stats) stats.forEach(function (r) {
        if (!r || r.type !== 'inbound-rtp' || r.kind !== 'video' || typeof r.id !== 'string' ||
            (videoTrack.id && r.trackIdentifier && r.trackIdentifier !== videoTrack.id) ||
            (trackMid != null && r.mid != null && r.mid !== trackMid)) return;
        var codec = r.codecId && stats.get(r.codecId);
        if (codec && /^video\/(rtx|red|ulpfec|flexfec(?:-03)?)$/i.test(codec.mimeType)) return;
        var key = JSON.stringify([r.id, r.ssrc]);
        var prior = track.previous.get(key), last = prior && prior.row;
        var repeat = sameSnapshot(last, r);
        // Count only identical observed reports on this SSRC. A real pause
        // during a cache run invalidates the next delta spanning that pause.
        next.set(key, {row:r, repeats:repeat ? Math.min(STATS_MISSED_POLLS, prior.repeats + 1) : 0,
          interrupted:!!(repeat && (gap || prior.interrupted))});
        if (!hasVideoCounters(r)) {
          if (key === track.key || (last && r.timestamp > last.timestamp &&
              (r.framesReceived > last.framesReceived || r.bytesReceived - last.bytesReceived >= STALL_MIN_BYTES))) {
            invalidActive = true;
          }
          return;
        }
        usable = true;
        if (!last || !hasVideoCounters(last)) return;
        var elapsed = r.timestamp - last.timestamp, bytes = r.bytesReceived - last.bytesReceived;
        var frames = r.framesDecoded - last.framesDecoded;
        if (elapsed <= 0 || !Number.isFinite(elapsed) || bytes < 0 || frames < 0 ||
            r.framesReceived < last.framesReceived || r.packetsReceived < last.packetsReceived) return;
        var rank = frames > 0 ? 3 : r.framesReceived > last.framesReceived ? 2 : bytes >= STALL_MIN_BYTES ? 1 : 0;
        if (!best || rank > best.rank || (rank === best.rank &&
            (key === track.key || (best.key !== track.key && key < best.key)))) {
          // A cached report can advance by 3s while actual polls continued at
          // 1s. Do not widen the gap limit for missing polls or stale sources.
          var continuous = !gap && !prior.interrupted && prior.repeats < STATS_MISSED_POLLS &&
            elapsed <= STALL_MAX_SAMPLE_GAP_MS + prior.repeats * STATS_POLL_MS;
          best = {key:key, rank:rank, r:r, last:last, elapsed:elapsed, bytes:bytes, frames:frames,
            continuous:continuous};
        }
      });
      var activeRow = next.get(track.key);
      var cached = activeRow && activeRow.repeats > 0;
      track.previous = next;
      // Several idle streams at startup: don't guess whose telemetry this is.
      if (best && ((!best.rank && best.key !== track.key && next.size > 1) ||
          (invalidActive && best.rank < 2))) best = null;
      // A short-lived cached snapshot neither counts as progress nor erases
      // existing evidence. A source that keeps returning it is still unusable.
      var key = best ? best.key : cached ? track.key : null;
      var reset = gap || key !== track.key || (!best && !cached);
      track.key = key;
      // An initial usable row is a baseline, not a missed delta.
      track.misses = best || (first && usable) ? 0 : Math.min(STATS_MISSED_POLLS, track.misses + 1);
      return {delta:best, reset:reset,
        unusable:!usable || (invalidActive && !best) || track.misses >= STATS_MISSED_POLLS, report:stats};
    }
    function hasVideoCounters(r) {
      return Number.isFinite(r.timestamp) && Number.isFinite(r.framesDecoded) && r.framesDecoded >= 0 &&
        Number.isFinite(r.bytesReceived) && r.bytesReceived >= 0;
    }
    function queryStats(source) {
      // A pending browser call can't be cancelled. After a timeout, stop
      // waiting but do not queue more requests on that source until it settles.
      if (pendingStatsReads.has(source)) return null;
      var reply;
      try { reply = source.getStats(); } catch (_) { return null; }
      pendingStatsReads.add(source);
      return new Promise(function (resolve) {
        function finish(stats) {
          if (cancelStatsRead !== finish) return;
          cancelStatsRead = null;
          root.clearTimeout(timeout);
          resolve(stats);
        }
        var timeout = root.setTimeout(function () { finish(null); }, STATS_READ_TIMEOUT_MS);
        cancelStatsRead = finish;
        Promise.resolve(reply).then(function (stats) {
          pendingStatsReads.delete(source);
          finish(stats);
        }, function () {
          pendingStatsReads.delete(source);
          finish(null);
        });
      });
    }
    async function readStats(source, track) {
      var stats = await queryStats(source);
      if (!valid()) return null;
      if (!stats || typeof stats.forEach !== 'function' || typeof stats.get !== 'function') stats = null;
      return selectInbound(stats, track);
    }
    function publishStatsHealth(health) {
      if (statsHealth === health) return;
      statsHealth = health;
      if (typeof opts.statsHealth === 'function') {
        try { opts.statsHealth(health); } catch (_) {}
      }
    }
    function selectedPath(stats, inbound) {
      var transport = inbound.transportId && stats.get(inbound.transportId);
      var pair = transport && transport.type === 'transport' && transport.selectedCandidatePairId &&
        stats.get(transport.selectedCandidatePairId);
      if (!pair || pair.type !== 'candidate-pair') return {};
      var local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
      // Never retain ICE addresses, credential-bearing URLs or candidate IDs.
      function kind(c) {
        return c && ['host','srflx','prflx'].includes(c.candidateType) ? c.candidateType : null;
      }
      return {
        rttSeconds: Number.isFinite(pair.currentRoundTripTime) && pair.currentRoundTripTime >= 0
          ? pair.currentRoundTripTime : undefined,
        localType: kind(local), remoteType: kind(remote)
      };
    }
    async function sample() {
      if (statsPending || !valid()) return;
      statsPending = true;
      try {
        var result;
        if (useReceiver) {
          result = await readStats(statsReceiver, statsTrack);
          if (!result || !valid()) return;
          if (result.unusable) {
            useReceiver = false;
            receiverRetry = RECEIVER_RETRY_POLLS;
            statsTrack = freshStatsTrack();
            resetEpoch();
            publishStatsHealth('unavailable');
          }
        } else if (statsReceiver && (receiverProbe || --receiverRetry <= 0)) {
          // Probe in a separate counter epoch while peer stats keep running.
          // Require repeated fresh deltas, rather than flip back on one row.
          if (!receiverProbe) {
            receiverProbe = freshStatsTrack();
            receiverProbePolls = receiverProbeDeltas = 0;
          }
          result = await readStats(statsReceiver, receiverProbe);
          if (!result || !valid()) return;
          receiverProbePolls++;
          if (result.reset || (result.delta && !result.delta.continuous)) receiverProbeDeltas = 0;
          if (result.delta && result.delta.continuous) {
            if (++receiverProbeDeltas >= RECEIVER_PROBE_DELTAS) {
              useReceiver = true;
              statsTrack = receiverProbe;
              resetEpoch();
            }
          }
          if (useReceiver || result.unusable || receiverProbePolls >= RECEIVER_PROBE_POLLS) {
            receiverProbe = null;
            receiverRetry = RECEIVER_RETRY_POLLS;
          }
        }
        if (!useReceiver) {
          if (!valid()) return;
          result = await readStats(pc, statsTrack);
        }
        if (!result || !valid()) return;
        var checkStall = !root.document.hidden && !visibilityChanged;
        var b = result.delta;
        // Cache hits can outlast a hide/show. Wait for the first fresh visible
        // report to discard the interval across that boundary.
        if (!root.document.hidden && b) visibilityChanged = false;
        if (result.reset || result.unusable || (b && !b.continuous)) resetEpoch();
        if (!checkStall) resetStall();
        if (!b) {
          if (result.unusable) publishStatsHealth('unavailable');
          return;
        }
        publishStatsHealth(useReceiver ? 'receiver' : 'peer');
        if (!valid()) return;
        var lost = Math.max(0, b.r.packetsLost - b.last.packetsLost);
        var received = Math.max(0, b.r.packetsReceived - b.last.packetsReceived);
        // A lost reference can stop the gateway's per-viewer mailbox before
        // Chrome sees a packet gap. The gateway checks for live source frames.
        if (b.frames > 0) refreshSent = false;
        if (checkStall && b.continuous && !restarting && !refreshSent && pc.connectionState === 'connected' &&
            !b.frames && (b.r.pliCount > b.last.pliCount || b.bytes === 0)) {
          refreshSent = true;
          opts.send({type:'rtc_refresh'});
        }
        opts.rate(b.bytes * 8 / (b.elapsed * 1000), b.frames * 1000 / b.elapsed, b.r,
          lost >= 3 && lost > (lost + received) * 0.025,
          {previous:b.last, intervalMs:b.elapsed, fresh:checkStall && b.continuous, ...selectedPath(result.report, b.r)});
        if (decoderStalled(b, checkStall && !restarting)) fallback('decoder_stall');
      } catch (_) {
        statsTrack = freshStatsTrack();
        resetEpoch();
      } finally { statsPending = false; }
    }
    var notified = false, restarted = false, restarting = false, restartAnswered = false, restartTimer = null;
    function recovered() {
      // A transient reconnection while createOffer() is pending still belongs
      // to the old ICE credentials. Wait for our actual restart answer.
      if (!valid() || !restarting || !restartAnswered || pc.connectionState !== 'connected' || pc.signalingState !== 'stable') return;
      restarting = false;
      root.clearTimeout(restartTimer);
      statsTrack = freshStatsTrack();
      resetEpoch();
      opts.send({type:'rtc_refresh'});
    }
    function recover() {
      if (!valid() || pc.connectionState === 'connected') return;
      restarted = restarting = true;
      restartTimer = root.setTimeout(function () { fallback('disconnected'); }, 4500);
      offer(true);
    }
    pc.onconnectionstatechange = function () {
      if (!valid()) return;
      root.clearTimeout(disconnected);
      if (pc.connectionState === 'connected' && !active && !notified) {
        notified = true;
        opts.send({type:'rtc_connected'});
      }
      if (pc.connectionState === 'connected') recovered();
      else if (pc.connectionState === 'closed') fallback('connection_failed');
      else if (!restarting && (pc.connectionState === 'disconnected' || pc.connectionState === 'failed')) {
        if (active && !restarted && pc.signalingState === 'stable') {
          disconnected = root.setTimeout(recover, 450);
        } else if (pc.connectionState === 'failed') fallback('connection_failed');
        else disconnected = root.setTimeout(function () { fallback('disconnected'); }, 1800);
      }
    };
    pc.ontrack = function (event) {
      if (!valid() || active || event.track.kind !== 'video' || probe.srcObject) return;
      try {
        videoTrack = event.track;
        statsReceiver = event.receiver && typeof event.receiver.getStats === 'function' ? event.receiver : null;
        useReceiver = !!statsReceiver;
        trackMid = event.transceiver && event.transceiver.mid;
        videoTrack.onended = function () { fallback('track_ended'); };
        // Mount without hiding or replacing the currently playing MSE video.
        opts.mount(probe);
        probe.addEventListener('loadeddata', scheduleReveal);
        probe.addEventListener('playing', scheduleReveal);
        callback = probe.requestVideoFrameCallback(function () {
          callback = null;
          showFrame();
        });
        probe.srcObject = new root.MediaStream([event.track]);
        probe.play().then(scheduleReveal, function () { fallback('play_failed'); });
      } catch (_) { fallback('attach_failed'); }
    };
    function start() {
      if (!valid() || requested) return;
      requested = true;
      return offer();
    }
    async function offer(restart) {
      try {
        if (!restart) {
          var tr = pc.addTransceiver('video', {direction: 'recvonly'});
          var codecs = root.RTCRtpReceiver.getCapabilities('video').codecs.filter(function (c) {
            return c.mimeType.toLowerCase() === 'video/h264' && /packetization-mode=1/.test(c.sdpFmtpLine || '');
          });
          if (!codecs.length || !tr.setCodecPreferences) return fallback('no_h264');
          tr.setCodecPreferences(codecs);
        }
        var offer = await pc.createOffer(restart ? {iceRestart:true} : undefined);
        if (!valid()) return;
        await pc.setLocalDescription(offer);
        if (!valid()) return;
        if (pc.iceGatheringState !== 'complete') await new Promise(function (resolve) {
          var grace = null;
          var deadline = root.setTimeout(function () { finishIce(); }, 900);
          finishIce = function () {
            root.clearTimeout(deadline);
            if (grace !== null) root.clearTimeout(grace);
            pc.onicegatheringstatechange = pc.onicecandidate = null;
            finishIce = null;
            resolve();
          };
          function checkIce() {
            if (!finishIce) return;
            if (pc.iceGatheringState === 'complete') return finishIce();
            if (grace === null && /^a=candidate:\S+ 1 udp \d+ (?:[\d.]+|[\w.-]+\.local) \d+ typ host\b/im.test(pc.localDescription.sdp)) {
              grace = root.setTimeout(finishIce, 100);
            }
          }
          pc.onicegatheringstatechange = checkIce;
          pc.onicecandidate = checkIce;
          checkIce();
        });
        if (!valid()) return;
        var message = {type:'rtc_offer', sdp:pc.localDescription.sdp};
        if (restart) message.restart = true;
        opts.send(message);
      } catch (_) { fallback('offer_failed'); }
    }
    return { pc: pc, start: start, close: close, fallback: fallback,
      answer: function (sdp, restart) {
        if (!valid() || !!restart !== restarting || pc.signalingState !== 'have-local-offer') return;
        pc.setRemoteDescription({type:'answer', sdp:sdp}).then(function () {
          if (!valid() || !restart) return;
          restartAnswered = true;
          recovered();
        }, function () { fallback('answer_failed'); });
      } };
  }
  root.ScrcpyGateRTC = {supported: supported, warm: warm, prepare: prepare, discard: discard, create: create};
})(typeof window === 'undefined' ? globalThis : window);

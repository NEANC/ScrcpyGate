'use strict';

// 投屏、控制和诊断共享同一条观看会话，离开工作台时由此模块释放。
window.ScrcpyGateMirrorTransport = function createMirrorTransport({
    Api, state, apiPost, apiRequest, requireSuccessful, unsupportedError, httpStatus, wsBase,
    currentUserIsAdmin, adaptQuality, adoptViewerStopSettings, currentLatencyTuning,
    PROFILE_LATENCY_TUNING, profileWidth, profileHeight, targetVideoMbps
}) {

  // 重建解码器期间保留上一帧，避免黑屏断开。
  var VIDEO_STALE_FADE_MS = 180;
  // 保留的上一帧最迟保留这么久：新解码器迟迟拿不到关键帧时，宁可露出黑屏也不能
  // 让一张旧画面无限期停在最上层（用户会以为画面卡死）。
  var VIDEO_STALE_MAX_WAIT_MS = 8000;
  // 需要新关键帧时向服务端发 player_reset 的最小间隔（服务端 VIDEO_RESET_COOLDOWN
  // 是 0.75s，这里略大一点，避免把无谓的控制消息打到设备上）。
  var VIDEO_KEYFRAME_REQUEST_INTERVAL_MS = 900;
  // 投屏诊断时间线保存在浏览器内存中，仅由本机面板查看和导出。
  // 保留最近 800 条事件；超过上限时移除最早的事件。
  var VIDEO_RECORD_LIMIT = 800;
  var VIDEO_RECORD_RATE_REPORT_MS = 60000;   // 码率样本最短间隔
  var VIDEO_RECORD_RATE_DELTA_MBPS = 1;      // 码率变化超过这个值也记一条

  // Control packets are tiny, but a slow mobile uplink can briefly build a
  // browser WebSocket buffer. Keep only the newest move while preserving
  // key/text/press/release packets, then retry without waiting for a repaint.
  var CONTROL_MOVE_BUFFER_LIMIT = 16384;
  var CONTROL_MOVE_RETRY_MS = 8;
  /* ---------------- 投屏视频管道(Raw v2 / JMuxer) ---------------- */

  function videoSurface() { return document.getElementById('video-surface'); }
  function videoCanvas() { return document.getElementById('raw-v2-surface'); }

  function emitVideoSize(width, height, authoritative) {
    var rawWidth = Number(width);
    var rawHeight = Number(height);
    if (!(rawWidth > 0 && rawHeight > 0)) return;
    if (authoritative === true) state.videoDimensionsAuthoritative = true;
    var normalizedWidth = Math.max(1, Math.round(rawWidth));
    var normalizedHeight = Math.max(1, Math.round(rawHeight));
    var changed = state.videoWidth !== normalizedWidth || state.videoHeight !== normalizedHeight;
    state.videoWidth = normalizedWidth;
    state.videoHeight = normalizedHeight;
    var orientation = normalizedWidth >= normalizedHeight ? 'landscape' : 'portrait';
    state.videoOrientation = orientation;
    if (!changed) return;
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:videosize', {
        detail: {
          width: normalizedWidth,
          height: normalizedHeight,
          authoritative: state.videoDimensionsAuthoritative,
          orientation: normalizedWidth >= normalizedHeight ? 'landscape' : 'portrait'
        }
      }));
    } catch (e) {}
  }

  function videoSourceDimensions() {
    var sessionVideo = state.session && state.session.video ? state.session.video : {};
    var maxSize = sessionVideo.max_size;
    var element = state.videoEl;
    var canvas = videoCanvas();
    var width = 0;
    var height = 0;
    // Raw v2 packet dimensions are authoritative and can arrive before the
    // browser updates HTMLMediaElement.videoWidth after a decoder rebuild.
    if (state.videoDimensionsAuthoritative && state.videoWidth > 0 && state.videoHeight > 0) {
      width = Number(state.videoWidth);
      height = Number(state.videoHeight);
    }
    if (!(width > 0 && height > 0)) {
      width = Number(element && element.videoWidth);
      height = Number(element && element.videoHeight);
    }
    if (!(width > 0 && height > 0) && canvas && canvas.width > 320 && canvas.height > 240) {
      width = Number(canvas.width);
      height = Number(canvas.height);
    }
    if (!(width > 0 && height > 0) && state.videoWidth > 0 && state.videoHeight > 0) {
      width = state.videoWidth;
      height = state.videoHeight;
    }
    if (!(width > 0 && height > 0)) {
      width = profileWidth(maxSize);
      height = profileHeight(maxSize);
    }
    return { width: Math.max(1, width), height: Math.max(1, height) };
  }

  /* 画面方向：0 / 90 / 180 / 270（270 内部用 -90 表示）。
     90 与 270 会把画面转置（宽高互换），180 只翻转不换宽高。 */
  function normalizeViewRotation(rotation) {
    var value = Number(rotation);
    if (value === 90 || value === -270) return 90;
    if (value === -90 || value === 270) return -90;
    if (value === 180 || value === -180) return 180;
    return 0;
  }

  function transposedViewRotation(rotation) {
    return rotation === 90 || rotation === -90;
  }

  function rotationTransform(rotation) {
    if (rotation === 90) return 'translate(-50%, -50%) rotate(90deg)';
    if (rotation === -90) return 'translate(-50%, -50%) rotate(-90deg)';
    if (rotation === 180) return 'translate(-50%, -50%) rotate(180deg)';
    return 'translate(-50%, -50%)';
  }

  function applyVideoRotationLayout(element) {
    if (!element || !element.style) return;
    element.style.objectFit = 'contain';
    var surface = videoSurface();
    var rect = surface && surface.getBoundingClientRect ? surface.getBoundingClientRect() : null;
    var containerWidth = Number(rect && rect.width) || Number(surface && surface.clientWidth) || 0;
    var containerHeight = Number(rect && rect.height) || Number(surface && surface.clientHeight) || 0;
    var rotated = transposedViewRotation(state.videoRotation);
    var source = videoSourceDimensions();
    var sourceAspect = source.width / source.height;
    var visualAspect = rotated ? 1 / sourceAspect : sourceAspect;
    var visualWidth = 0;
    var visualHeight = 0;
    if (containerWidth > 0 && containerHeight > 0 && visualAspect > 0) {
      var containerAspect = containerWidth / containerHeight;
      if (visualAspect > containerAspect) {
        visualWidth = containerWidth;
        visualHeight = containerWidth / visualAspect;
      } else {
        visualHeight = containerHeight;
        visualWidth = containerHeight * visualAspect;
      }
    }

    // Size the media element to the source aspect instead of relying on a
    // wide container plus object-fit:contain. This preserves every source
    // pixel and removes black letterboxing after the actual stream size is
    // known. The fallback keeps the element fill behavior during startup.
    if (!(visualWidth > 0 && visualHeight > 0)) {
      element.style.inset = '0';
      element.style.width = '100%';
      element.style.height = '100%';
      element.style.maxWidth = '';
      element.style.maxHeight = '';
      element.style.left = '';
      element.style.top = '';
      element.style.right = '';
      element.style.bottom = '';
      element.style.transform = '';
      element.style.transformOrigin = '';
      return;
    }

    var elementWidth = rotated ? visualHeight : visualWidth;
    var elementHeight = rotated ? visualWidth : visualHeight;
    element.style.inset = 'auto';
    element.style.left = '50%';
    element.style.top = '50%';
    element.style.right = 'auto';
    element.style.bottom = 'auto';
    element.style.width = Math.max(1, elementWidth) + 'px';
    element.style.height = Math.max(1, elementHeight) + 'px';
    element.style.maxWidth = 'none';
    element.style.maxHeight = 'none';
    element.style.transform = rotationTransform(state.videoRotation);
    element.style.transformOrigin = 'center center';
  }

  function updateVideoRotationLayout() {
    var surface = videoSurface();
    if (surface && surface.classList) {
      surface.classList.toggle('rotated', transposedViewRotation(state.videoRotation));
      surface.classList.toggle('rotated-180', state.videoRotation === 180);
    }
    var canvas = videoCanvas();
    if (canvas && canvas.style) {
      canvas.style.position = 'absolute';
      canvas.style.background = 'transparent';
      canvas.style.objectFit = 'contain';
    }
    applyVideoRotationLayout(canvas);
    applyVideoRotationLayout(state.videoEl);
  }

  function setVideoRotation(rotation) {
    var previousRotation = state.videoRotation;
    state.videoRotation = normalizeViewRotation(rotation);
    if (previousRotation !== state.videoRotation) {
      videoRecord('rotate', 'info', '画面显示方向变化', {
        from: previousRotation,
        to: state.videoRotation
      });
    }
    updateVideoRotationLayout();
    if (state.scrcpyInput && state.scrcpyInput.setViewportRotation) {
      state.scrcpyInput.setViewportRotation(state.videoRotation);
    }
    if (state.scrcpyInput && state.scrcpyInput.invalidateGeometry) {
      state.scrcpyInput.invalidateGeometry();
    }
    return state.videoRotation;
  }

  function setFullscreenMode(active) {
    state.fullscreenMode = !!active;
    if (state.scrcpyInput && state.scrcpyInput.setFullscreenMode) {
      state.scrcpyInput.setFullscreenMode(state.fullscreenMode);
    }
    updateVideoRotationLayout();
    syncScrcpyInputGeometry();
    return state.fullscreenMode;
  }

  if (window.addEventListener) window.addEventListener('resize', updateVideoRotationLayout);

  function ensureVideoElement(presentedElement) {
    var surface = videoSurface();
    if (!surface) return null;
    if (state.videoEl && state.videoEl.parentNode) return state.videoEl;
    var el = presentedElement || document.createElement('video');
    el.id = 'sg-raw-v2-video';
    if (presentedElement) el.removeAttribute('aria-hidden');
    el.tabIndex = 0;
    el.setAttribute('autoplay', '');
    el.setAttribute('muted', '');
    el.setAttribute('playsinline', '');
    // Keep the media element hidden until a decoded frame is actually
    // presented.  MSE's `sourceopen`/JMuxer onReady is not a render signal;
    // exposing the element there can briefly show a green or half-decoded
    // frame during the first decoder configuration.
    el.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:transparent;touch-action:none;opacity:0;transition:opacity 80ms linear;';
    // Keep the gate explicit for lightweight WebViews and test DOM shims that
    // do not parse cssText into individual style properties.
    el.style.opacity = '0';
    el.style.transition = 'opacity 80ms linear';
    updateVideoRotationLayout();
    var refreshVideoGeometry = function () {
      // A retired decoder can still dispatch resize/metadata while it drains.
      if (state.videoEl !== el) return;
      if (Number(el.videoWidth) > 0 && Number(el.videoHeight) > 0) {
        var sizeKey = Number(el.videoWidth) + 'x' + Number(el.videoHeight);
        if (state.videoRecordLastSize !== sizeKey) {
          state.videoRecordLastSize = sizeKey;
          videoRecord('size', 'info', '解码画面尺寸', { width: Number(el.videoWidth), height: Number(el.videoHeight) });
        }
        emitVideoSize(el.videoWidth, el.videoHeight, true);
      }
      updateVideoRotationLayout();
      syncScrcpyInputGeometry();
      if (state.videoTransition) {
        var landscape = Number(el.videoWidth) >= Number(el.videoHeight);
        var turn = state.videoTransition.landscape !== landscape ? (landscape ? -90 : 90) : 0;
        state.videoTransition.moveTo(el, turn);
      }
    };
    el.addEventListener('loadedmetadata', refreshVideoGeometry);
    el.addEventListener('resize', refreshVideoGeometry);
    // A static stream may have already presented its only frame before playing.
    el.addEventListener('loadeddata', function () { scheduleVideoFrameReveal(el); });
    el.addEventListener('playing', function () { scheduleVideoFrameReveal(el); });
    surface.insertBefore(el, surface.firstChild);
    state.videoEl = el;
    updateVideoRotationLayout();
    return el;
  }

  function stopVideoLatencyGuard() {
    if (state.videoLatencyTimer) {
      window.clearInterval(state.videoLatencyTimer);
      state.videoLatencyTimer = null;
    }
    if (state.releaseVideoRate) state.releaseVideoRate();
    state.videoLatencyLastSeekAt = 0;
    state.videoLatencyRecovering = false;
  }

  function startVideoLatencyGuard() {
    if (state.videoLatencyTimer) return;
    // Keep headroom for the encoder's 100 ms static repeats. Only change
    // the rate we own, and give it back immediately on a stall or teardown.
    var video = state.videoEl;
    var owned = 0;
    var low = 0, high = 0, reserveUntil = 0;
    function setRate(rate) {
      if (!video) return;
      try {
        if (owned && video.playbackRate !== owned) owned = 0;
        if (!owned && video.playbackRate !== 1) return;
        if (video.playbackRate !== rate) video.playbackRate = rate;
        owned = rate === 1 ? 0 : rate;
      } catch (e) { owned = 0; }
    }
    function resetRate() {
      low = high = 0;
      if (owned) setRate(1);
    }
    function onWaiting() {
      if (state.videoFrameReady) reserveUntil = Date.now() + 3000;
      resetRate();
    }
    if (video && video.addEventListener) {
      video.addEventListener('waiting', onWaiting);
      video.addEventListener('seeking', resetRate);
      video.addEventListener('pause', resetRate);
    }
    state.releaseVideoRate = function () {
      resetRate();
      if (video && video.removeEventListener) {
        video.removeEventListener('waiting', onWaiting);
        video.removeEventListener('seeking', resetRate);
        video.removeEventListener('pause', resetRate);
      }
      state.releaseVideoRate = null;
    };
    function adjustRate(el, lag, tuning) {
      var player = state.jmuxer;
      if (!player || !player.sgShortGop || !state.videoFrameReady || el.paused || el.seeking ||
          el.readyState < 3 || state.rawV2AwaitingKeyframe || lag >= tuning.seekThresholdSeconds) {
        resetRate();
        return;
      }
      var smooth = player.sgSmoothPlayback;
      var extra = smooth && Date.now() < reserveUntil ? 0.025 : 0;
      var floor = smooth ? 0.130 + extra : 0.110;
      var ceiling = smooth ? 0.185 + extra : 0.160;
      low = smooth && lag < 0.105 + extra ? low + 1 : 0;
      high = lag >= ceiling ? high + 1 : 0;
      if (owned && el.playbackRate !== owned) owned = 0;
      if ((owned > 1 && lag <= floor) || (owned && owned < 1 && lag >= floor)) resetRate();
      else if (!owned && high >= 2) setRate(smooth ? 1.08 : 1.10);
      else if (!owned && low >= 2) setRate(0.94);
    }
    state.videoLatencyTimer = window.setInterval(function () {
      var el = state.videoEl;
      if (!el || el !== video || !el.buffered || !el.buffered.length || el.seeking) return resetRate();
      var end;
      try { end = el.buffered.end(el.buffered.length - 1); } catch (e) { return resetRate(); }
      var current = Number(el.currentTime);
      if (!isFinite(end) || !isFinite(current)) return resetRate();
      // JMuxer also checks once per second. Use an upper/lower hysteresis pair
      // so normal append jitter does not cause repeated seeks and waiting /
      // playing event churn on otherwise healthy streams.
      var tuning = currentLatencyTuning();
      var now = (window.performance && typeof window.performance.now === 'function')
        ? window.performance.now() : Date.now();
      var lag = end - current;
      adjustRate(el, lag, tuning);
      if (state.videoLatencyRecovering && lag <= tuning.recoverySeconds) {
        state.videoLatencyRecovering = false;
        return;
      }
      if (lag > tuning.seekThresholdSeconds
        && now - state.videoLatencyLastSeekAt >= tuning.seekCooldownMs) {
        state.videoLatencyLastSeekAt = now;
        state.videoLatencyRecovering = true;
        // 诊断用：回跳会把解码链拉到一个可能已经没有关键帧的区间，是「黑一下又
        // 恢复」的候选原因之一；限流（seekCooldownMs）之下最多每秒一条。
        try {
          console.info('[scrcpygate] video latency seek lag=' + lag.toFixed(2)
            + 's threshold=' + tuning.seekThresholdSeconds + 's');
        } catch (e) {}
        videoRecord('seek', 'info', '延迟回跳压缩积压', {
          lag_s: Math.round(lag * 100) / 100,
          threshold_s: tuning.seekThresholdSeconds
        });
        // Seeking within MSE changes playback position, not the incoming
        // H.264 reference chain. Keep feeding consecutive delta frames.
        try {
          el.currentTime = Math.max(el.buffered.start(el.buffered.length - 1), end - tuning.recoverySeconds);
        } catch (e) {
          state.videoLatencyRecovering = false;
        }
      }
    }, 200);
  }

  function clearStaleVideoRetireTimer() {
    if (state.staleVideoRetireTimer) {
      window.clearInterval(state.staleVideoRetireTimer);
      state.staleVideoRetireTimer = null;
    }
  }

  function removeStaleVideoElement() {
    clearStaleVideoRetireTimer();
    var stale = state.staleVideoEl;
    state.staleVideoEl = null;
    if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
  }

  function retireStaleVideoElement(el) {
    // 新画面已经稳定显示：淡出旧画面并移除，形成平滑切换。
    clearStaleVideoRetireTimer();
    var stale = state.staleVideoEl;
    state.staleVideoEl = null;
    if (!stale || stale === el || !stale.parentNode) return;
    stale.style.transition = 'opacity ' + VIDEO_STALE_FADE_MS + 'ms linear';
    stale.style.opacity = '0';
    window.setTimeout(function () {
      if (stale.parentNode) stale.parentNode.removeChild(stale);
    }, VIDEO_STALE_FADE_MS + 60);
  }

  function staleVideoRetireReady() {
    // 跳帧恢复时仍需等到参考帧可用再撤掉旧画面。
    return state.rawV2KeyframeSeen && !state.rawV2AwaitingKeyframe;
  }

  function scheduleStaleVideoRetire(el) {
    if (state.staleVideoRetireTimer) return;
    var startedAt = Date.now();
    state.staleVideoRetireTimer = window.setInterval(function () {
      if (!state.staleVideoEl || state.staleVideoEl === el || state.videoEl !== el) {
        clearStaleVideoRetireTimer();
        return;
      }
      var timedOut = Date.now() - startedAt >= VIDEO_STALE_MAX_WAIT_MS;
      if (staleVideoRetireReady() || timedOut) retireStaleVideoElement(el);
    }, 200);
  }

  function destroyPlayer(keepElement) {
    stopVideoLatencyGuard();
    state.videoPlaying = false;
    state.videoFrameReady = false;
    if (state.videoFrameRevealTimer) {
      window.clearTimeout(state.videoFrameRevealTimer);
      state.videoFrameRevealTimer = null;
    }
    var oldVideo = state.videoEl;
    if (oldVideo && state.videoFrameCallbackId !== null && typeof oldVideo.cancelVideoFrameCallback === 'function') {
      try { oldVideo.cancelVideoFrameCallback(state.videoFrameCallbackId); } catch (e) {}
    }
    state.videoFrameCallbackId = null;
    if (state.jmuxer) {
      if (sharedRawV2 && sharedRawV2.cancelStartup) sharedRawV2.cancelStartup(state.jmuxer);
      try { state.jmuxer.destroy(); } catch (e) {}
      state.jmuxer = null;
    }
    if (state.scrcpyInput && state.videoEl && state.scrcpyInput.videoElement === state.videoEl) {
      destroyScrcpyInput();
    }
    if (!keepElement) {
      if (state.videoTransition) state.videoTransition.dispose();
      state.videoTransition = null;
      if (state.videoEl && state.videoEl.parentNode) state.videoEl.parentNode.removeChild(state.videoEl);
      removeStaleVideoElement();
    }
    state.videoEl = null;
    var canvas = videoCanvas();
    var unavailable = document.getElementById('stream-unavailable');
    // 重建期间旧画面仍然可见：不要露出占位层，否则会遮住冻结的最后一帧。
    if (!keepElement) {
      if (canvas) canvas.style.display = '';
      if (unavailable) unavailable.style.display = '';
    }
    updateVideoRotationLayout();
  }

  function markVideoFrameReady(el) {
    if (state.videoEl !== el || state.videoFrameReady || !state.watchActive) return;
    if (!state.rawV2KeyframeSeen || el.readyState < 2 || !el.videoWidth || !el.videoHeight) return;
    if (state.videoFrameRevealTimer !== null) {
      window.clearTimeout(state.videoFrameRevealTimer);
      state.videoFrameRevealTimer = null;
    }
    state.videoFrameReady = true;
    if (state.videoSocket) state.videoSocket.sgPlayableAt = performance.now();
    if (state.jmuxer && state.jmuxer.sgFirstIdrAt) {
      videoRecord('startup_ready', 'info', '首帧已就绪', {
        keyframe_to_ready_ms: Math.round(performance.now() - state.jmuxer.sgFirstIdrAt)
      });
    }
    state.videoPlaying = true;
    if (state.rtcActive) state.rtcFallbackReason = null;
    state.firstFrameRecoveryCount = 0;
    clearFirstFrameWatchdog();
    el.style.opacity = '1';
    if (state.videoTransition) state.videoTransition.reveal();
    if (staleVideoRetireReady()) {
      retireStaleVideoElement(el);
    } else {
      // 旧画面还在、新解码器尚未拿到关键帧：先别撤旧画面（撤了就是黑屏），
      // 等关键帧到达或超过 VIDEO_STALE_MAX_WAIT_MS 再撤。
      scheduleStaleVideoRetire(el);
    }
    var canvas = videoCanvas();
    var unavailable = document.getElementById('stream-unavailable');
    if (canvas) canvas.style.display = 'none';
    if (unavailable) unavailable.style.display = 'none';
    recordMediaRoute('frame_ready');
    emitVideoLifecycle('scrcpygate:videoplaying');
  }

  function scheduleVideoFrameReveal(el) {
    if (!el || state.videoEl !== el || state.videoFrameReady || !state.watchActive) return;
    // Arm before the first feed. The compositor can present a single frame
    // before playing fires, or suppress callbacks on a hidden video surface.
    if (state.videoFrameCallbackId === null && typeof el.requestVideoFrameCallback === 'function') {
      try {
        state.videoFrameCallbackId = el.requestVideoFrameCallback(function () {
          if (state.videoEl !== el) return;
          state.videoFrameCallbackId = null;
          markVideoFrameReady(el);
        });
      } catch (e) { state.videoFrameCallbackId = null; }
    }
    if (el.readyState < 2 || state.videoFrameRevealTimer !== null) return;
    state.videoFrameRevealTimer = window.setTimeout(function () {
      if (state.videoEl !== el) return;
      state.videoFrameRevealTimer = null;
      markVideoFrameReady(el);
    }, 80);
  }

  function ensurePlayer() {
    var JMuxer = window.JMuxer;
    if (!JMuxer) {
      var canvas = videoCanvas();
      if (canvas && canvas.getContext) {
        var ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, canvas.width || 640, canvas.height || 360);
          ctx.fillStyle = '#8e8e93';
          ctx.font = '13px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('视频组件未加载(JMuxer)', (canvas.width || 640) / 2, (canvas.height || 360) / 2);
        }
      }
      return false;
    }
    if (state.jmuxer) return true;
    var el = ensureVideoElement();
    if (!el) return false;
    var sessionVideo = state.session && state.session.video ? state.session.video : {};
    var configuredFps = Number((sessionVideo.encoder && sessionVideo.encoder.max_fps) || sessionVideo.max_fps);
    var fps = isFinite(configuredFps) && configuredFps > 0
      ? Math.max(1, Math.min(120, Math.round(configuredFps)))
      : 24;
    try {
      var player = state.jmuxer = new JMuxer({
        node: el,
        mode: 'video',
        flushingTime: 0,
        clearBuffer: true,
        // Keep the MSE tail short so interaction follows the device instead
        // of replaying an old frame after a transient network stall.
        // JMuxer's default cancelDelay runs every second. A 500ms bound keeps
        // live latency controlled without seeking on every small append gap;
        // the low-latency preset tightens it to 250ms (see PROFILE_LATENCY_TUNING).
        maxDelay: currentLatencyTuning().maxDelayMs,
        fps: fps,
        readFpsFromTrack: true,
        debug: false,
        onReady: function () {
          if (state.videoEl !== el || state.jmuxer !== player) return;
          try {
            if (sharedRawV2 && sharedRawV2.flushStartup && !sharedRawV2.flushStartup(player, el)) {
              state.rawV2AwaitingKeyframe = true;
              requestFreshKeyframe('startup_gap');
            }
          } catch (error) {
            schedulePlayerRecovery();
            return;
          }
          state.videoSurfaceReady = true;
          startVideoLatencyGuard();
          if (state.controlOwnership) bindScrcpyInput(state.deviceId);
          syncScrcpyInputGeometry();
          // The element is muted and inline, so this is safe on mobile and
          // avoids waiting for a second user gesture after an MSE rebuild.
          if (el && typeof el.play === 'function') {
            try { var playResult = el.play(); if (playResult && playResult.catch) playResult.catch(function () {}); } catch (e) {}
          }
        },
        onError: function () {
          if (state.videoEl !== el) return;
          schedulePlayerRecovery();
        }
      });
    } catch (e) {
      state.jmuxer = null;
      return false;
    }
    if (state.controlOwnership) bindScrcpyInput(state.deviceId);
    state.jmuxer.sgShortGop = !!(sessionVideo.encoder && sessionVideo.encoder.short_gop);
    state.jmuxer.useServerCadence = true;
    try {
      state.jmuxer.useServerCadence = window.sessionStorage.getItem('sg.serverCadence') !== '0';
    } catch (e) { /* Storage may be disabled. Keep the default timing. */ }
    state.jmuxer.sgSmoothPlayback = state.jmuxer.sgShortGop && state.jmuxer.useServerCadence &&
      sessionVideo.profile !== 'low_latency';
    return true;
  }

  var RAW_V2_HEADER_LENGTH = 32;
  var RAW_V2_MAX_PACKET_BYTES = 25165824;
  var RAW_V2_FLAG_KEYFRAME = 0x01;
  var RAW_V2_FLAG_CONFIG = 0x02;
  var RAW_V2_FLAG_DISCONTINUITY = 0x04;

  function resetRawV2State(clearTransport) {
    state.rawV2Sequence = 0;
    state.rawV2SequenceSeen = false;
    state.rawV2KeyframeSeen = false;
    state.rawV2AwaitingKeyframe = true;
    state.rawV2LastFedAt = 0;
    state.rawV2LastFedSequence = 0;
    state.rawV2LastFedSequenceSeen = false;
    state.rawV2KeyframeRequestAt = 0;
    state.videoFrameReady = false;
    state.videoPlaying = false;
    state.rawV2ConfigGeneration = 0;
    state.rawV2ConfigGenerationSeen = false;
      state.videoWidth = 0;
      state.videoHeight = 0;
      state.videoDimensionsAuthoritative = false;
    if (clearTransport) {
      state.videoOrientation = '';
      state.rawV2Transport = '';
      state.videoUpstream = null;
      state.rtcFallback = false;
      state.rtcFallbackReason = null;
      state.rawV2PacketUnit = '';
      state.rawV2ProtocolVersion = null;
    }
  }

  function rawV2U16(bytes, offset) {
    return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
  }

  function rawV2U32(bytes, offset) {
    return ((bytes[offset] * 0x1000000) + ((bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3])) >>> 0;
  }

  // 共享的 Raw v2 解析器（static/shared/raw-v2.js，宫格播放器同样使用）。
  // 未加载时回退到本文件内的等价实现，保证单独引用适配器也能工作。
  var sharedRawV2 = window.ScrcpyGateRawV2 || null;

  function parseRawV2Packet(data) {
    if (sharedRawV2 && typeof sharedRawV2.parse === 'function') return sharedRawV2.parse(data);
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length < RAW_V2_HEADER_LENGTH) throw new Error('raw-v2-short-header');
    if (bytes.length > RAW_V2_MAX_PACKET_BYTES) throw new Error('raw-v2-packet-too-large');
    if (bytes[0] !== 0x53 || bytes[1] !== 0x47 || bytes[2] !== 0x56 || bytes[3] !== 0x32) throw new Error('raw-v2-magic');
    if (bytes[4] !== 1) throw new Error('raw-v2-version');
    var flags = bytes[5];
    if (flags & ~(RAW_V2_FLAG_KEYFRAME | RAW_V2_FLAG_CONFIG | RAW_V2_FLAG_DISCONTINUITY)) throw new Error('raw-v2-flags');
    var headerLength = rawV2U16(bytes, 6);
    if (headerLength !== RAW_V2_HEADER_LENGTH) throw new Error('raw-v2-header-length');
    var payloadLength = rawV2U32(bytes, 28);
    if (headerLength + payloadLength !== bytes.length) throw new Error('raw-v2-payload-length');
    return {
      sequence: rawV2U32(bytes, 8),
      configGeneration: rawV2U32(bytes, 12),
      publishedMs: (rawV2U32(bytes, 16) * 4294967296 + rawV2U32(bytes, 20)) / 1000,
      width: rawV2U16(bytes, 24),
      height: rawV2U16(bytes, 26),
      keyframe: !!(flags & RAW_V2_FLAG_KEYFRAME),
      containsConfig: !!(flags & RAW_V2_FLAG_CONFIG),
      discontinuity: !!(flags & RAW_V2_FLAG_DISCONTINUITY),
      payload: bytes.slice(headerLength)
    };
  }

  function rawV2SequenceIsNewer(next, current) {
    if (sharedRawV2 && typeof sharedRawV2.sequenceIsNewer === 'function') return sharedRawV2.sequenceIsNewer(next, current);
    var distance = (Number(next) - Number(current)) >>> 0;
    return distance !== 0 && distance < 0x80000000;
  }

  function recreateVideoPlayer(reason) {
    state.videoSurfaceReady = false;
    // 新解码器从零开始：在拿到关键帧之前不要喂任何 P 帧，否则解码器没有参考帧、
    // 只能输出黑/绿屏，而保留的旧画面又会被揭示兜底撤掉。
    state.rawV2AwaitingKeyframe = true;
    state.rawV2LastFedSequenceSeen = false;
    videoRecord('rebuild', 'warn', '重建解码器', {
      reason: String(reason || 'unknown'),
      sequence: state.rawV2Sequence
    });
    var previous = state.videoEl;
    var transition = window.ScrcpyGateVideoTransition;
    var snapshot = transition && transition.capture(previous);
    if (snapshot) {
      if (state.videoTransition) state.videoTransition.dispose();
      state.videoTransition = snapshot;
    }
    destroyPlayer(true);
    var ok = ensurePlayer();
    // Normal rotation stays visually connected, but a decoder that never
    // presents a new frame must still enter the existing bounded recovery.
    if (ok) scheduleFirstFrameWatchdog();
    if (state.videoTransition) {
      removeStaleVideoElement();
      if (previous && previous.parentNode) previous.parentNode.removeChild(previous);
    } else if (previous && previous.parentNode) {
      // 保留上一帧：新解码器就绪前继续显示旧画面，避免重建期间黑屏。
      removeStaleVideoElement();
      state.staleVideoEl = previous;
      previous.style.pointerEvents = 'none';
      previous.style.zIndex = '1';
      var next = state.videoEl;
      if (next && next.style) next.style.zIndex = '0';
    }
    return ok;
  }

  function clearFirstFrameWatchdog() {
    if (state.firstFrameTimer) {
      window.clearTimeout(state.firstFrameTimer);
      state.firstFrameTimer = null;
    }
  }

  function scheduleFirstFrameWatchdog() {
    clearFirstFrameWatchdog();
    state.firstFrameTimer = window.setTimeout(function () {
      state.firstFrameTimer = null;
      if (!state.watchActive || (state.rawV2KeyframeSeen && state.videoPlaying) || !state.videoSocket || state.videoSocket.readyState !== 1) return;
      if (state.firstFrameRecoveryCount < 1) {
        state.firstFrameRecoveryCount += 1;
        try { state.videoSocket.send(JSON.stringify({ type: 'player_reset' })); } catch (e) {}
        recreateVideoPlayer('first_frame_timeout');
        scheduleFirstFrameWatchdog();
      } else {
        // A second timeout means the current transport is no longer making
        // progress. Close it before reporting failure so it cannot block a
        // later, explicitly requested reconnect.
        state.watchActive = false;
        closeVideoSocket(true);
        emitVideoLifecycle('scrcpygate:videofailed');
      }
    }, 8000);
  }

  function schedulePlayerRecovery() {
    if (state.rtcActive) return;
    var wasVisible = state.videoFrameReady || state.videoPlaying;
    state.videoSurfaceReady = false;
    if (wasVisible) emitVideoLifecycle('scrcpygate:videodrop');
    if (state.playerRecoveryTimer) return;
    state.playerRecoveryTimer = window.setTimeout(function () {
      state.playerRecoveryTimer = null;
      if (!state.watchActive || !state.videoSocket || state.videoSocket.readyState !== 1) return;
      try { state.videoSocket.send(JSON.stringify({ type: 'player_reset' })); } catch (e) {}
      recreateVideoPlayer('player_recovery');
    }, 250);
  }

  function requestFreshKeyframe(reason) {
    // 服务端收到 player_reset 会立刻补发缓存关键帧并请求设备补一个 IDR，
    // 比等编码器自然出关键帧（这类设备实测可达数秒）快得多。按间隔限流，
    // 避免把无谓的控制消息打到设备上。
    state.rawV2AwaitingKeyframe = true;
    var now = Date.now();
    if (state.rawV2KeyframeRequestAt && now - state.rawV2KeyframeRequestAt < VIDEO_KEYFRAME_REQUEST_INTERVAL_MS) return;
    state.rawV2KeyframeRequestAt = now;
    if (!state.videoSocket || state.videoSocket.readyState !== 1) return;
    try {
      state.videoSocket.send(JSON.stringify({ type: 'player_reset' }));
    } catch (e) {
      return;
    }
    try {
      console.info('[scrcpygate] video awaiting keyframe reason=' + String(reason)
        + ' sequence=' + String(state.rawV2Sequence) + ' last_fed=' + String(state.rawV2LastFedSequence));
    } catch (e) {}
    videoRecord('keyframe_wait', 'warn', '请求服务端补关键帧', {
      reason: String(reason),
      sequence: state.rawV2Sequence,
      last_fed: state.rawV2LastFedSequence
    });
  }

  function acceptRawV2Packet(packet) {
    var sequence = Number(packet.sequence) >>> 0;
    var configGeneration = Number(packet.configGeneration) >>> 0;
    if (state.rawV2SequenceSeen && !rawV2SequenceIsNewer(sequence, state.rawV2Sequence)) return false;
    if (
      state.rawV2ConfigGenerationSeen
      && configGeneration !== state.rawV2ConfigGeneration
      && !rawV2SequenceIsNewer(configGeneration, state.rawV2ConfigGeneration)
    ) return false;
    var generationChanged = state.rawV2ConfigGenerationSeen && configGeneration !== state.rawV2ConfigGeneration;
    state.rawV2Sequence = sequence;
    state.rawV2SequenceSeen = true;
    state.rawV2ConfigGeneration = configGeneration;
    state.rawV2ConfigGenerationSeen = true;
    if (packet.discontinuity || generationChanged) {
      // A new SPS/PPS is a normal decoder boundary (rotation/quality), not a
      // lost viewing connection. Transport failures retain their recovery UI.
      var wasVisible = state.videoFrameReady || state.videoPlaying;
      if (wasVisible && !generationChanged) emitVideoLifecycle('scrcpygate:videodrop');
      if (!recreateVideoPlayer(packet.discontinuity ? 'discontinuity' : 'config_change')) {
        schedulePlayerRecovery();
        return false;
      }
    }
    // scrcpy codec metadata is sent once at startup; after a rotation only the
    // decoded dimensions are current. Do not overwrite those on every packet.
    if (packet.width > 0 && packet.height > 0 &&
        (generationChanged || packet.discontinuity || !state.videoDimensionsAuthoritative)) {
      var canvas = videoCanvas();
      if (canvas) { canvas.width = packet.width; canvas.height = packet.height; }
      emitVideoSize(packet.width, packet.height, true);
      updateVideoRotationLayout();
      syncScrcpyInputGeometry(packet.width, packet.height);
    }
    if ((packet.discontinuity || generationChanged) && state.videoTransition) {
      var oldOrientation = state.videoTransition.landscape ? 'landscape' : 'portrait';
      var turn = oldOrientation !== state.videoOrientation
        ? (state.videoOrientation === 'landscape' ? -90 : 90) : 0;
      state.videoTransition.moveTo(state.videoEl, turn);
    }
    return true;
  }
  function stopViewerForPolicy(mode) {
    if (!state.watchActive) return;
    var deviceId = state.deviceId;
    var clientId = state.session && state.session.client_id || '';
    var token = state.viewerToken;
    resetWatchBinding();
    document.dispatchEvent(new CustomEvent('scrcpygate:viewer-stopped', {
      detail:{deviceId:deviceId, clientId:clientId, mode:mode, reason:'viewer_stop_policy'}
    }));
    // A connection awaiting hello might still hold an unattached reservation.
    if (!clientId && token && deviceId) {
      handlerViewerStop({body:{deviceId:deviceId, clientId:clientId, viewerToken:token}}).catch(function () {});
    }
  }

  function linkViewerControl() {
    if (state.session && state.session.client_id && state.controlSocketDevice === state.deviceId) {
      controlSend({type:'bind_viewer', id:state.session.client_id});
    }
  }

  function startViewer(deviceId, body) {
    return apiRequest('/api/devices/' + encodeURIComponent(deviceId) + '/mirror/start', {
      method: 'POST', query: { compact: true }, body: body
    });
  }

  /* ---------------- 实测码率(客户端按收到的视频字节统计) ---------------- */

  var VIDEO_RATE_WINDOW_MS = 1000;
  var VIDEO_RATE_HISTORY_MS = 5000;

  var playbackSample = null;
  function mediaDelta(value, previous) {
    return Number.isFinite(value) && Number.isFinite(previous) && value >= previous ? value - previous : null;
  }
  function playbackVideoStats(now) {
    var el = state.videoEl, previous = playbackSample;
    playbackSample = null;
    if (!state.videoFrameReady || !el || document.hidden || typeof el.getVideoPlaybackQuality !== 'function') return null;
    var q;
    try { q = el.getVideoPlaybackQuality(); } catch (e) { return null; }
    if (!q || !Number.isFinite(q.totalVideoFrames) || !Number.isFinite(q.droppedVideoFrames) ||
        q.totalVideoFrames < q.droppedVideoFrames) return null;
    var decoded = el.webkitDecodedFrameCount; // Nonstandard; only exposed by some MSE browsers.
    playbackSample = { element: el, at: now, total: q.totalVideoFrames, dropped: q.droppedVideoFrames, decoded: decoded };
    if (!previous || previous.element !== el || now - previous.at < VIDEO_RATE_WINDOW_MS * 0.5) return null;
    var total = mediaDelta(q.totalVideoFrames, previous.total);
    var dropped = mediaDelta(q.droppedVideoFrames, previous.dropped);
    if (total === null || dropped === null || total < dropped) return null;
    // Media Playback Quality counts displayed plus dropped frames, not decoded
    // frames. Sample counters here instead of adding a JS callback per frame.
    var elapsed = (now - previous.at) / 1000;
    var decodedFrames = mediaDelta(decoded, previous.decoded);
    return { presentedFps: (total - dropped) / elapsed, browserDropped: dropped,
      elementDecodedFps: decodedFrames === null ? null : decodedFrames / elapsed };
  }

  // Use the existing stats tick. Bound timeline writes even on persistently poor links.
  var lastHealth = null;
  function recordVideoHealth(s) {
    if (!s || !state.videoFrameReady || document.hidden || !videoRecordAllowed()) {
      lastHealth = null;
      return;
    }
    var now = performance.now();
    var route = state.rtcActive ? 'direct' : state.rawV2Transport;
    var issues = [];
    if (s.freezes > 0) issues.push('freeze');
    if (s.bufferMs >= 150 && route === 'direct') issues.push('buffer');
    if (s.receivedFps >= 10 && Number.isFinite(s.decodeMs) && s.decodeMs * s.receivedFps > 1000) issues.push('decode_load');
    if (s.lossPercent >= 2) issues.push('loss');
    if (s.browserDropped >= 3 || s.rtcDropped >= 3) issues.push('drops');
    if (s.receivedFps >= 5 && s.decodedFps === 0) issues.push('decode');
    var reason = issues.join('+');
    var prev = lastHealth && lastHealth.route === route ? lastHealth : null;
    if (prev && now - prev.at < (reason === prev.reason ? (reason ? 5000 : 15000) : 0)) return;
    lastHealth = {at:now, route:route, reason:reason};
    var data = {route:route, issue:reason || null, ice_path:state.rtcPath};
    ['seconds','receivedMbps','receivedFps','decodedFps','presentedFps','browserDropped','rtcDropped',
      'rttMs','lossPercent','rtpPacketsLost','jitterMs','bufferMs','freezes','freezeMs','decodeMs','pli','nack'].forEach(function (key) {
      data[key] = Number.isFinite(s[key]) ? Math.round(s[key] * 100) / 100 : null;
    });
    videoRecord('video_health', reason ? 'warn' : 'info',
      reason ? '画面异常 · ' + reason : prev && prev.reason ? '本次采样未再触发异常' : '播放质量采样', data);
  }

  function emitVideoStats(sample, status) {
    recordVideoHealth(sample);
    var el = state.videoFrameReady && state.videoEl;
    // Measurements and the last target supplied by the server have different
    // meanings. Neither is substituted for a measurement the browser lacks.
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:videostats', { detail: {
        deviceId: state.videoSocketDevice || state.deviceId || '',
        transport: state.rtcActive ? 'webrtc' : state.rawV2Transport || null,
        targetMbps: targetVideoMbps(state.session && state.session.video),
        width: el && el.videoWidth || null,
        height: el && el.videoHeight || null,
        sample: sample,
        status: status || (sample ? 'measured' : 'pending')
      } }));
    } catch (e) {}
  }
  function resetVideoRateMeter(status) {
    if (state.videoSocket) state.videoSocket.sgProbe = null;
    state.videoRateStartedAt = 0;
    state.videoRateFirstAt = 0;
    state.videoRateHistory = [];
    state.videoRateBytes = 0;
    state.videoRateFrames = 0;
    if (state.videoRateTimer) {
      window.clearInterval(state.videoRateTimer);
      state.videoRateTimer = null;
    }
    state.videoRateMbps = 0;
    state.videoFps = 0;
    playbackSample = null;
    emitVideoStats(null, status);
  }

  // Only probe the active video socket. The rate controller's probes are
  // server-timed and are absent for fixed bitrate sessions.
  function socketRtt(ws, now) {
    if (document.hidden || ws.readyState !== 1) {
      ws.sgProbe = null;
      return null;
    }
    var probe = ws.sgProbe;
    var rtt = probe && now - probe.sent < 6000 ? probe.rtt : null;
    if ((!probe || now - probe.sent >= 3000) && !ws.bufferedAmount) {
      ws.sgProbeId = (ws.sgProbeId || 0) % 2147483647 + 1;
      ws.sgProbe = {token:ws.sgProbeId, sent:now, rtt:null};
      try { ws.send(JSON.stringify({type:'video_ping', token:ws.sgProbeId})); }
      catch (_) { ws.sgProbe = null; }
    }
    return rtt;
  }

  function flushVideoRate() {
    if (state.rtcActive) return;
    if (!state.videoSocket) {
      resetVideoRateMeter();
      return;
    }
    // 后台标签页会延迟定时器；按实际接收时长计算，跳过紧随其后的短窗口。
    var end = performance.now();
    var durationMs = end - state.videoRateStartedAt;
    if (durationMs < VIDEO_RATE_WINDOW_MS * 0.5) return;
    state.videoRateStartedAt = end;
    var liveMbps = state.videoRateBytes * 8 / (durationMs * 1000);
    var receivedFps = state.videoRateFrames * 1000 / durationMs;
    state.videoRateMbps = Math.round(liveMbps * 10) / 10;
    state.videoFps = Math.round(receivedFps);
    state.videoRateBytes = 0;
    state.videoRateFrames = 0;
    // 窗口内只保留到达时间和长度，不持有视频缓冲区。按实际时间截取最近 5 秒。
    var history = state.videoRateHistory;
    var span = Math.min(VIDEO_RATE_HISTORY_MS, end - state.videoRateFirstAt);
    var bytes = 0, frames = 0;
    for (var i = history.length - 1; i >= 0 && history[i].at >= end - VIDEO_RATE_HISTORY_MS; i--) {
      bytes += history[i].bytes;
      frames += history[i].frames;
    }
    history.splice(0, i + 1);
    var playback = playbackVideoStats(end);
    emitVideoStats({
      seconds: durationMs / 1000, receivedMbps: liveMbps, receivedFps: receivedFps,
      decodedFps: playback ? playback.elementDecodedFps : null,
      presentedFps: playback ? playback.presentedFps : null, browserDropped: playback ? playback.browserDropped : null,
      rttMs: socketRtt(state.videoSocket, end), rtcDropped: null, rtpPacketsLost: null, lossPercent: null,
      average: span > 0 ? { seconds: span / 1000, fps: frames * 1000 / span, mbps: bytes * 8 / (span * 1000) } : null
    });
    // 记录里不要每秒一条码率：至少间隔 60s，或变化 ≥1 Mbps 且已过 15s 才记（帧率一并带上）。
    var now = Date.now();
    var elapsed = state.videoRecordLastRateAt ? now - state.videoRecordLastRateAt : Number.POSITIVE_INFINITY;
    var previous = state.videoRecordLastRateMbps;
    var bigChange = previous !== null && previous !== undefined
      && Math.abs(state.videoRateMbps - previous) >= VIDEO_RECORD_RATE_DELTA_MBPS;
    if (elapsed >= VIDEO_RECORD_RATE_REPORT_MS || (bigChange && elapsed >= 15000)) {
      state.videoRecordLastRateAt = now;
      state.videoRecordLastRateMbps = state.videoRateMbps;
      videoRecord('rate', 'info', '实测码率', { mbps: state.videoRateMbps, fps: state.videoFps });
    }
  }

  // Legacy sends one NAL per message, sometimes prefixed by SPS/PPS.
  // Count only the first slice (first_mb_in_slice = Exp-Golomb 0, leading bit 1).
  function legacyStartsFrame(bytes) {
    for (var i = 2; i + 2 < bytes.length; i++) {
      if (bytes[i] !== 1 || bytes[i-1] || bytes[i-2]) continue;
      var type = bytes[i+1] & 31;
      if (type === 1 || type === 5) return !!(bytes[i+2] & 128);
    }
    return false;
  }

  function noteVideoBytes(count, startsFrame) {
    var bytes = Number(count) || 0;
    if (bytes <= 0) return;
    var now = performance.now();
    var history = state.videoRateHistory;
    while (history.length && history[0].at < now - VIDEO_RATE_HISTORY_MS) history.shift();
    var frames = startsFrame === false ? 0 : 1;
    history.push({ at: now, bytes: bytes, frames: frames });
    state.videoRateBytes += bytes;
    state.videoRateFrames += frames;
    if (!state.videoRateTimer) {
      state.videoRateStartedAt = state.videoRateFirstAt = now;
      state.videoRateTimer = window.setInterval(flushVideoRate, VIDEO_RATE_WINDOW_MS);
    }
  }

  function stopRTC() {
    var receiver = state.rtcViewer;
    state.rtcViewer = null;
    state.rtcStats = null;
    if (state.videoSocket) state.videoSocket.sgMedia = null;
    state.rtcEpoch = null;
    state.rtcPath = null;
    if (receiver) receiver.close();
    if (state.rtcActive) {
      state.rtcActive = false;
      destroyPlayer();
      resetVideoRateMeter();
    }
  }

  function applyUpstreamFallback(msg) {
    var code = msg.rtc_fallback_reason;
    if (state.rtcActive || state.rtcViewer || msg.rtc || state.rawV2Transport !== 'raw-v2' ||
        ['upstream_ice_timeout','upstream_ice','upstream_prepare','upstream_video'].indexOf(code) < 0) return;
    state.videoUpstream = state.videoSocket && state.videoSocket.sgDirectADB ? 'adb-direct' : 'adb-forward';
    state.rtcFallback = true;
    state.rtcFallbackReason = code;
    emitVideoLifecycle('scrcpygate:videoroute');
  }

  function startRTC(ws, epoch) {
    if (!window.ScrcpyGateRTC || state.rtcViewer) return;
    function current() { return state.watchActive && state.videoSocket === ws && ws.readyState === 1; }
    state.rtcEpoch = epoch;
    var startedAt = performance.now();
    function send(data) {
      if (!current()) return;
      if (data.restart) ws.sgMedia = null;
      ws.send(JSON.stringify(Object.assign({rtc_epoch: epoch}, data)));
    }
    try {
      var viewer = window.ScrcpyGateRTC.create({
        deviceId: state.deviceId,
        current: function () { return current() && state.rtcViewer === viewer; },
        send: send,
        mount: function (element) {
          var surface = videoSurface();
          if (!surface) throw new Error('surface missing');
          surface.insertBefore(element, surface.firstChild);
        },
        present: function (element) {
          if (!videoSurface()) throw new Error('surface missing');
          if (state.playerRecoveryTimer) window.clearTimeout(state.playerRecoveryTimer);
          state.playerRecoveryTimer = null;
          destroyPlayer();
          resetVideoRateMeter();
          state.rtcActive = true;
          state.rtcFallback = false;
          emitVideoLifecycle('scrcpygate:videoroute');
          var el = ensureVideoElement(element);
          if (!el) throw new Error('surface missing');
          state.videoSurfaceReady = true;
          state.rawV2KeyframeSeen = true;
          state.rawV2AwaitingKeyframe = false;
          emitVideoSize(el.videoWidth, el.videoHeight, true);
          emitVideoLifecycle('scrcpygate:videokeyframe');
          markVideoFrameReady(el);
          if (state.controlOwnership) bindScrcpyInput(state.deviceId);
          syncScrcpyInputGeometry();
          videoRecord('rtc', 'info', 'WebRTC 首帧已就绪', { elapsed_ms: Math.round(performance.now() - startedAt) });
        },
        rate: function (mbps, fps, report, loss, windowStats) {
          if (!current() || state.rtcViewer !== viewer || !state.rtcActive) return;
          var now = performance.now();
          if (loss) ws.sgLossAt = now;
          state.videoRateMbps = Math.round(mbps * 10) / 10;
          state.videoFps = Math.round(fps);
          state.rtcStats = {decoded: report.framesDecoded, dropped: report.framesDropped,
            packetsLost: report.packetsLost, freezes: report.freezeCount};
          var previous = windowStats && windowStats.previous;
          var path = windowStats && windowStats.localType && windowStats.remoteType
            ? windowStats.localType + '/' + windowStats.remoteType : null;
          if (path !== state.rtcPath) {
            state.rtcPath = path;
            recordMediaRoute('ice_path');
          }
          var decoded = previous && mediaDelta(report.framesDecoded, previous.framesDecoded);
          var decodeTime = previous && mediaDelta(report.totalDecodeTime, previous.totalDecodeTime);
          var frozen = previous && mediaDelta(report.totalFreezesDuration, previous.totalFreezesDuration);
          var delay = previous && mediaDelta(report.jitterBufferDelay, previous.jitterBufferDelay);
          var emitted = previous && mediaDelta(report.jitterBufferEmittedCount, previous.jitterBufferEmittedCount);
          var span = windowStats && windowStats.intervalMs / 1000;
          var received = previous ? mediaDelta(report.framesReceived, previous.framesReceived) : null;
          var packets = previous ? mediaDelta(report.packetsReceived, previous.packetsReceived) : null;
          var lost = previous ? mediaDelta(report.packetsLost, previous.packetsLost) : null;
          ws.sgMedia = null;
          if (windowStats && windowStats.fresh && span > 0 && span <= 2.5 && packets !== null && lost !== null) {
            ws.sgMedia = {at:now, sample:{received:packets, lost:lost,
              rttMs:Number.isFinite(windowStats.rttSeconds) ? Math.round(windowStats.rttSeconds * 1000) : null,
              jitterMs:Number.isFinite(report.jitter) ? Math.round(report.jitter * 1000) : null,
              nack:mediaDelta(report.nackCount, previous.nackCount)}};
          }
          var playback = playbackVideoStats(now);
          emitVideoStats({
            seconds: span > 0 ? span : null,
            receivedMbps: Number.isFinite(mbps) && mbps >= 0 ? mbps : null,
            receivedFps: received !== null && span > 0 ? received / span : null,
            decodedFps: Number.isFinite(fps) && fps >= 0 ? fps : null,
            presentedFps: playback ? playback.presentedFps : null, browserDropped: playback ? playback.browserDropped : null,
            rttMs: windowStats && Number.isFinite(windowStats.rttSeconds) && windowStats.rttSeconds >= 0
              ? windowStats.rttSeconds * 1000 : null,
            rtcDropped: previous ? mediaDelta(report.framesDropped, previous.framesDropped) : null,
            rtpPacketsLost: lost,
            jitterMs: Number.isFinite(report.jitter) ? report.jitter * 1000 : null,
            bufferMs: emitted > 0 && Number.isFinite(delay) ? delay * 1000 / emitted : null,
            freezes: previous ? mediaDelta(report.freezeCount, previous.freezeCount) : null,
            freezeMs: Number.isFinite(frozen) ? frozen * 1000 : null,
            decodeMs: decoded > 0 && Number.isFinite(decodeTime) ? decodeTime * 1000 / decoded : null,
            pli: previous ? mediaDelta(report.pliCount, previous.pliCount) : null,
            nack: previous ? mediaDelta(report.nackCount, previous.nackCount) : null,
            lossPercent: packets !== null && lost !== null && packets + lost > 0
              ? 100 * lost / (packets + lost) : null,
            average: null
          });
        },
        statsHealth: function (status) {
          if (status === 'unavailable' && current() && state.rtcViewer === viewer && state.rtcActive) {
            state.rtcStats = state.rtcPath = ws.sgMedia = null;
            recordMediaRoute('stats_unavailable');
            resetVideoRateMeter('unavailable');
          }
        },
        fallback: function (reason, active) {
          stopRTC();
          state.rtcFallback = true;
          state.rtcFallbackReason = String(reason || 'unknown').slice(0, 60);
          emitVideoLifecycle('scrcpygate:videoroute');
          videoRecord('rtc', 'warn', 'WebRTC 回退到原播放器', {
            reason: reason, route: 'direct', elapsed_ms: Math.round(performance.now() - startedAt)
          });
          if (active) {
            resetRawV2State(false);
            scheduleFirstFrameWatchdog();
          }
          recordMediaRoute('rtc_fallback');
          send({type:'rtc_fallback'});
          // Open MSE while the server primes its decoder boundary.
          if (active) ensurePlayer();
        }
      });
      state.rtcViewer = viewer;
      viewer.start();
    } catch (_) {
      stopRTC();
      state.rtcFallback = true;
      state.rtcFallbackReason = 'setup_failed';
      emitVideoLifecycle('scrcpygate:videoroute');
      recordMediaRoute('rtc_fallback');
      send({type:'rtc_fallback'});
    }
  }

  function openVideoSocket(deviceId, viewerToken) {
    // 以视频通道实际绑定的设备为准判断"换设备":状态里的 deviceId 可能已被
    // sessions.create 提前改写,不能作为唯一依据。
    var deviceChanged = String(state.videoSocketDevice || state.deviceId || '') !== String(deviceId || '');
    // 换设备必须丢弃上一台设备的控制通道,否则按键/手势会继续发到旧设备。
    if (deviceChanged) {
      closeControlSocket();
    }
    closeVideoSocket(deviceChanged);
    state.videoSocketDevice = deviceId;
    state.deviceId = deviceId;
    state.viewerToken = viewerToken || '';
    // A reconnect gets a new client ID in hello. Never pair the previous ID with this token.
    if (state.session) state.session.client_id = '';
    state.watchActive = true;
    if (!state.authInvalid) state.viewerStopTerminal = false;
    state.firstFrameRecoveryCount = 0;
    resetRawV2State(true);
    window.ViewerPolicy.join('single', function () { return state.videoSocket; }, stopViewerForPolicy, state.viewerStopSettings);
    if (!state.watchActive) return;
    var query = '';
    var queryParts = [];
    if (window.ScrcpyGateRTC && window.ScrcpyGateRTC.supported()) queryParts.push('rtc=1');
    if (state.viewerToken) queryParts.push('viewer_token=' + encodeURIComponent(state.viewerToken));
    if (queryParts.length) query = '?' + queryParts.join('&');
    var url = wsBase() + '/ws/devices/' + encodeURIComponent(deviceId) + '/video' + query;
    var ws;
    try { ws = new window.WebSocket(url); } catch (e) { attemptVideoReconnect(); return; }
    state.videoSocket = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = function () {
      if (state.videoSocket !== ws) return;
      window.ViewerPolicy.sync();
      if (state.videoSocket !== ws) return;
      state.rtcFallback = false;
      recordMediaRoute('video_socket_open');
      emitVideoLifecycle('scrcpygate:videoopen');
    };
    ws.onmessage = function (event) {
      if (state.videoSocket !== ws) return;
      if (typeof event.data === 'string') {
        var msg;
        try { msg = JSON.parse(event.data); } catch (e) {
          return;
        }
        // 原始层：控制面消息原文（派生事件只保留结论，原文才能看到被摘要掉的字段）。
        // SDP contains ephemeral ICE credentials. Keep it out of diagnostic exports.
        if (msg.type === 'video_pong') {
          var probe = ws.sgProbe;
          if (probe && !state.rtcActive && !document.hidden && probe.token === msg.token && probe.rtt === null) {
            probe.rtt = performance.now() - probe.sent;
          }
          return;
        }
        if (msg.type === 'rate_probe') {
          if (ws.readyState !== 1) return;
          var now = performance.now();
          var ack = {type:'rate_ack', token:msg.token,
            loss:!!(state.rtcActive && ws.sgLossAt && now - ws.sgLossAt < 1250)};
          if (state.rtcActive) {
            ack.media = !document.hidden && ws.sgMedia && now - ws.sgMedia.at < 1500 ? ws.sgMedia.sample : null;
            ws.sgMedia = null;
          }
          ws.send(JSON.stringify(ack));
          return;
        }
        if (msg.type === 'rtc_upstream_fallback') {
          applyUpstreamFallback(msg);
          recordMediaRoute('rtc_upstream_fallback');
          return;
        }
        if (msg.type === 'rtc_ready') {
          if (msg.rtc === true && state.rawV2Transport === 'raw-v2') {
            state.rtcFallback = false;
            state.rtcFallbackReason = null;
            state.videoUpstream = 'webrtc-helper';
            recordMediaRoute('rtc_ready');
            startRTC(ws, msg.rtc_epoch);
          }
          return;
        }
        if (msg.type === 'rtc_answer' || msg.type === 'rtc_fallback') {
          if (state.rtcViewer && state.rtcEpoch === msg.rtc_epoch) {
            if (msg.type === 'rtc_answer') state.rtcViewer.answer(msg.sdp, msg.restart === true);
            else state.rtcViewer.fallback('server_fallback');
          }
          return;
        }
        if (typeof msg.type === 'string' && msg.type.startsWith('rtc_')) return;
        if (msg.type === 'hello') {
          if (msg.policy) adoptViewerStopSettings(msg.policy);
          if (state.videoSocket !== ws) return;
          window.ViewerPolicy.limit('single', msg.limit_seconds);
          scheduleFirstFrameWatchdog();
          state.rawV2Transport = String(msg.video_transport || '');
          state.rawV2PacketUnit = String(msg.video_packet_unit || '');
          state.rawV2ProtocolVersion = Number.isInteger(msg.video_protocol_version) && msg.video_protocol_version >= 0
            ? msg.video_protocol_version : null;
          ws.sgDirectADB = msg.control_upstream === 'scrcpy-adb-direct';
          state.videoUpstream = videoSourceFromHello(msg);
          if (state.videoUpstream === 'adb-forward' || state.videoUpstream === 'adb-direct') applyUpstreamFallback(msg);
          recordMediaRoute('video_hello');
          emitVideoLifecycle('scrcpygate:videohello');
          if (msg.rtc && state.rawV2Transport === 'raw-v2') startRTC(ws, msg.rtc_epoch);
          else if (window.ScrcpyGateRTC) window.ScrcpyGateRTC.discard();
          if (msg.session) state.session = Object.assign({}, msg.session, { client_id: msg.client_id || '' });
          emitViewerUpdate(state.session, deviceId, !!msg.session);
          // 画面（含中断后的重连）一旦握手成功，就核对一次控制权是否还在自己手上。
          linkViewerControl();
          revalidateControlOwnership();
          if (msg.session && msg.session.video) {
            var v = msg.session.video;
            // Open the local MSE source while the encoder prepares its IDR.
            // The packet handler retries creation and owns the reveal gate.
            if ((msg.rtc || (v.encoder && v.encoder.short_gop)) && state.rawV2Transport === 'raw-v2' && !state.jmuxer) ensurePlayer();
            if (v && v.max_size) {
              var canvas = videoCanvas();
              if (canvas) {
                canvas.width = profileWidth(v.max_size);
                canvas.height = profileHeight(v.max_size);
                emitVideoSize(canvas.width, canvas.height);
              }
            }
          }
        } else if (msg.type === 'stream_reset') {
          var wasVisible = state.videoFrameReady || state.videoPlaying;
          stopRTC();
          videoRecord('reset', 'warn', '服务端重置画面流', {
            generation: msg.generation,
            was_visible: wasVisible
          });
          resetVideoRateMeter();
          if (msg.video && state.session) {
            state.session.video = msg.video;
            emitViewerUpdate(state.session, deviceId);
          }
          state.videoUpstream = null;
          state.rtcFallback = false;
          state.rtcFallbackReason = null;
          resetRawV2State(false);
          destroyPlayer();
          recordMediaRoute('stream_reset');
          if (wasVisible) emitVideoLifecycle('scrcpygate:videodrop');
        } else if (msg.type === 'viewer_limit') {
          window.ViewerPolicy.limit('single', msg.limit_seconds);
        } else if (msg.type === 'viewer_policy') {
          window.ViewerPolicy.limit('single', msg.limit_seconds);
          adoptViewerStopSettings(msg.policy);
        } else if (msg.type === 'mirror_status' || msg.type === 'session_update') {
          if (msg.session) state.session = Object.assign({}, state.session || {}, msg.session);
          emitViewerUpdate(state.session, deviceId);
        }
        return;
      }
      if (state.rtcActive) return;
      var bytes = new Uint8Array(event.data);
      if (state.rawV2Transport === 'legacy-annexb') {
        noteVideoBytes(bytes.byteLength, legacyStartsFrame(bytes));
        state.rawV2LastFedAt = Date.now();
        if (!ensurePlayer()) { schedulePlayerRecovery(); return; }
        if (!state.rawV2KeyframeSeen) {
          state.rawV2KeyframeSeen = true;
          videoRecord('keyframe', 'info', '收到首个关键帧（legacy 通道）', { bytes: bytes.byteLength });
          emitVideoLifecycle('scrcpygate:videokeyframe');
        }
        state.rawV2AwaitingKeyframe = false;
        if (!state.videoFrameReady) scheduleVideoFrameReveal(state.videoEl);
        try { state.jmuxer.feed({ video: bytes, duration: 0 }); } catch (e) {}
        return;
      }
      try {
        var packet = parseRawV2Packet(bytes);
        if (!acceptRawV2Packet(packet)) return;
        noteVideoBytes(packet.payload.byteLength);
        if (!ensurePlayer()) { schedulePlayerRecovery(); return; }
        // 原始层：每个 Raw v2 包的包头（序号/类型/长度/代数/帧间隔），不含像素数据。
        // 派生事件只记「异常」，这里把每一帧的元数据都留下，便于对齐服务端日志与
        // 复现「帧在到但画面不动」这类问题。
        if (packet.keyframe) {
          var wasWaitingKeyframe = state.rawV2AwaitingKeyframe || !state.rawV2KeyframeSeen;
          state.rawV2KeyframeSeen = true;
          state.rawV2AwaitingKeyframe = false;
          if (wasWaitingKeyframe) {
            videoRecord('keyframe', 'info', '关键帧到达，恢复解码', {
              sequence: packet.sequence,
              last_fed: state.rawV2LastFedSequence
            });
          }
          emitVideoLifecycle('scrcpygate:videokeyframe');
        }
        try {
          if (packet.keyframe) {
            scheduleVideoFrameReveal(state.videoEl);
            // One local progress check per player. Avoid resetting the shared stream.
            if (!state.videoFrameReady && !state.jmuxer.sgFirstIdrAt) {
              var initialPlayer = state.jmuxer;
              var initialVideo = state.videoEl;
              initialPlayer.sgFirstIdrAt = performance.now();
              window.setTimeout(function () {
                if (state.jmuxer !== initialPlayer || state.videoEl !== initialVideo || !state.watchActive ||
                    state.videoFrameReady || document.hidden) return;
                if (initialVideo.readyState >= 2) { markVideoFrameReady(initialVideo); return; }
                videoRecord('startup_wait', 'warn', '关键帧到达后仍在等待首帧', {
                  mse_open: !!initialPlayer.mseReady, ready_state: initialVideo.readyState,
                  buffered_ranges: initialVideo.buffered.length, feed_count: state.jmuxerFeedCount || 0
                });
                if (initialPlayer.mseReady && initialVideo.buffered.length === 0 &&
                    typeof initialPlayer.releaseBuffer === 'function') initialPlayer.releaseBuffer();
                if (initialVideo.paused) initialVideo.play().catch(function () {});
              }, 750);
            }
          }
          if (sharedRawV2 && sharedRawV2.feedAccessUnit) sharedRawV2.feedAccessUnit(state.jmuxer, state.videoEl, packet);
          else state.jmuxer.feed({ video: packet.payload, duration: 0, isLastVideoFrameComplete: true });
          state.rawV2LastFedSequence = packet.sequence;
          state.rawV2LastFedSequenceSeen = true;
          state.jmuxerFeedCount = (state.jmuxerFeedCount || 0) + 1;
        } catch (e) {
          requestFreshKeyframe('feed_failed');
        }
      } catch (e) {
        state.watchActive = false;
        state.videoSurfaceReady = false;
        // A malformed packet is terminal for this viewer.  Clear the same
        // session state as stop-self so a later page action cannot reuse the
        // stale device or one-time viewer token.
        try { ws.close(1002, 'invalid raw v2 packet'); } catch (ignore) {}
        clearCurrentSession(deviceId, '');
        emitVideoLifecycle('scrcpygate:videofailed');
      }
    };
    ws.onclose = function (event) {
      // A previous socket can close after a new generation has already been
      // installed. Its event must not reset the new stream or schedule a
      // second reconnect.
      if (state.videoSocket !== ws) return;
      var stablePlayback = state.videoFrameReady && Number.isFinite(ws.sgPlayableAt) &&
        performance.now() - ws.sgPlayableAt >= VIDEO_STABLE_MS;
      stopRTC();
      clearFirstFrameWatchdog();
      state.videoSocket = null;
      resetVideoRateMeter();
      resetRawV2State(true);
      recordMediaRoute('video_socket_closed');
      if (!state.watchActive) {
        destroyPlayer();
        state.videoSurfaceReady = false;
        emitViewerUpdate(state.session, deviceId);
        return;
      }
      var closeReason = String(event && event.reason || '').toLowerCase();
      videoRecord('socket_close', 'warn', '视频通道关闭', {
        code: event && event.code,
        reason: event && event.reason ? String(event.reason).slice(0, 60) : '',
        retry: state.videoRetryCount
      });
      if (event && (event.code === 4401 || (event.code === 4403 && /session|auth|login/.test(closeReason)))) {
        invalidateAuthentication();
        return;
      }
      // 到期账户仍然保持登录（可以浏览与续期），只是投屏被拒绝：不要把它当作
      // 登录失效踢回登录页，而是停止观看并明确告知原因。
      if (event && event.code === 4403 && /account/.test(closeReason)) {
        giveUpVideoWatch();
        try { document.dispatchEvent(new CustomEvent('scrcpygate:account-expired', { detail: { scope: 'mirror' } })); } catch (e) {}
        emitViewerUpdate(state.session, deviceId);
        return;
      }
      // 权限撤销或服务端明确终止当前观看时，不再自动重连；普通网络抖动仍走退避重连。
      if (event && event.code === 4410 && closeReason === 'session_limit') {
        stopViewerForPolicy('limit');
        return;
      }
      if (event && event.code === 4412 && /^viewer_(hidden|blur|idle)$/.test(closeReason)) {
        stopViewerForPolicy(closeReason.slice(7));
        return;
      }
      if (event && [4403, 4410, 4411, 4412].indexOf(event.code) >= 0) {
        if (event.code === 4403 && window.ScrcpyGateAccess) window.ScrcpyGateAccess.check();
        giveUpVideoWatch();
        emitViewerUpdate(state.session, deviceId);
        return;
      }
      // A successful handshake alone must never replenish the retry budget.
      if (stablePlayback) state.videoRetryCount = 0;
      emitVideoLifecycle('scrcpygate:videodrop');
      attemptVideoReconnect(true);
    };
    ws.onerror = function () {
      if (state.videoSocket !== ws) return;
      try { ws.close(); } catch (e) {}
    };
  }

  function closeVideoSocket(destroy) {
    var hadSocket = !!state.videoSocket;
    stopRTC();
    cancelVideoReconnect();
    clearFirstFrameWatchdog();
    resetVideoRateMeter();
    if (state.playerRecoveryTimer) {
      window.clearTimeout(state.playerRecoveryTimer);
      state.playerRecoveryTimer = null;
    }
    if (state.videoSocket) {
      try { state.videoSocket.close(1000); } catch (e) {}
      state.videoSocket = null;
      state.videoSocketDevice = '';
    }
    if (destroy) {
      if (window.ViewerPolicy) window.ViewerPolicy.leave('single');
      resetRawV2State(true);
      state.watchActive = false;
      state.videoRetryCount = 0;
      destroyPlayer();
    }
    if (hadSocket) recordMediaRoute('video_socket_closed');
  }

  function emitViewerUpdate(session, deviceId, budgetHandshake) {
    var s = session || {};
    var count = Number(s.viewer_count != null ? s.viewer_count : s.clients);
    if (!isFinite(count)) count = 0;
    // 会话自带 video 时同步画质胶囊:开始投屏后无需等设备列表刷新。
    var quality = adaptQuality(s.video);
    if (quality) {
      try {
        document.dispatchEvent(new CustomEvent('scrcpygate:quality', {
          detail: Object.assign({}, quality, { deviceId: deviceId || state.deviceId || '', budgetHandshake: !!budgetHandshake })
        }));
      } catch (e) {}
    }
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:viewers', {
        detail: { deviceId: deviceId || state.deviceId || '', count: Math.max(0, count), session: s }
      }));
    } catch (e) {}
  }

  /* ---------------- 视频断线自动重连 ---------------- */

  var VIDEO_RETRY_DELAYS = [1000, 3000, 7000, 15000, 30000, 60000];
  var VIDEO_STABLE_MS = 5000;

  function emitVideoLifecycle(name) {
    var mapped = VIDEO_RECORD_LIFECYCLE[name];
    if (mapped) videoRecord(name.slice('scrcpygate:'.length), mapped[1], mapped[0], videoRecordLifecycleData(name));
    try { document.dispatchEvent(new CustomEvent(name)); } catch (e) {}
  }

  /* ---------------- 投屏实时记录（管理员排查用，只存在本机浏览器） ----------------
     记录的是"画面管道上发生了什么"：连接、握手、关键帧、跳号丢帧、重建解码器、
     延迟回跳、服务端重置、通道关闭原因、码率/分辨率/方向变化、控制权变化等。
     设计取舍：
       - 只进内存（环形缓冲），不落盘也不上报，避免给服务端加存储/隐私成本；
       - 码率这类高频事件做节流，否则 400 条缓冲几秒就被刷满；
       - 导出走 text()/json()，管理员可以直接把证据贴进 issue。 */

  var VIDEO_RECORD_LIFECYCLE = {
    'scrcpygate:videoopen': ['视频通道已打开，等待握手', 'info'],
    'scrcpygate:videohello': ['握手完成，等待关键帧', 'info'],
    'scrcpygate:videoplaying': ['画面开始播放', 'info'],
    'scrcpygate:videodrop': ['画面中断，进入恢复流程', 'warn'],
    'scrcpygate:videofailed': ['画面失败，已停止自动重连', 'error']
  };

  function videoRecordAllowed() {
    if (state.authInvalid) return false;
    return !recordCapturePaused && recordAdministrator();
  }

  function recordAdministrator() {
    try {
      var session = window.ScrcpyGateSession;
      var user = session && typeof session.current === 'function' ? session.current() : null;
      if (!user) return false;
      return user.roleKey === 'admin' || user.role === '管理员' || user.isAdmin === true;
    } catch (e) {
      return false;
    }
  }

  function videoSourceFromHello(msg) {
    if (['adb-forward', 'adb-direct', 'webrtc-helper'].includes(msg.video_upstream)) return msg.video_upstream;
    // An authenticated RTC readiness announcement is positive helper evidence.
    // Raw v2 alone never means that an ADB video socket was used upstream.
    return msg.rtc === true && msg.video_transport === 'raw-v2' ? 'webrtc-helper' : null;
  }

  function mediaRouteSnapshot() {
    var ws = state.videoSocket;
    var videoOpen = !!(state.watchActive && ws && ws.readyState === 1);
    var device = state.videoSocketDevice || state.deviceId || '';
    var control = state.controlSocket;
    var controlOpen = !!(control && control.readyState === 1 && device && state.controlSocketDevice === device);
    var standby = videoOpen ? state.rawV2Transport || null : null;
    var media = videoOpen && state.videoFrameReady ? (state.rtcActive ? 'webrtc' : standby) : null;
    return {
      device_id: device,
      media: media,
      phase: media ? 'playing' : (videoOpen ? 'waiting_for_frame' : (state.watchActive ? 'connecting' : 'stopped')),
      gateway_to_browser_video_ws: videoOpen ? 'websocket' : null,
      compatibility_video: standby,
      compatibility_protocol_version: standby ? state.rawV2ProtocolVersion : null,
      device_to_gateway_video: videoOpen ? state.videoUpstream || null : null,
      rtc_fallback_reason: videoOpen ? state.rtcFallbackReason || null : null,
      ...(media === 'webrtc' && state.rtcPath ? {ice_path:state.rtcPath} : {}),
      browser_to_gateway_control: controlOpen ? 'websocket' : null,
      gateway_to_device_control: controlOpen ? (ws && ws.sgDirectADB ? 'scrcpy-adb-direct' : 'scrcpy-adb-forward') : null,
      local_control_lease: controlOpen ? !!state.controlOwnership : null
    };
  }

  function recordMediaRoute(event) {
    if (!videoRecordAllowed()) return;
    var route = mediaRouteSnapshot();
    var key = JSON.stringify(route);
    if (state.recordedRouteKey === key) return;
    state.recordedRouteKey = key;
    videoRecord('media_route', 'info', '投屏媒体与控制链路', Object.assign({ event: event }, route));
  }

  function videoRecordLifecycleData(name) {
    if (name === 'scrcpygate:videodrop' || name === 'scrcpygate:videofailed') {
      return { sequence: state.rawV2Sequence, last_fed: state.rawV2LastFedSequence, retry: state.videoRetryCount };
    }
    if (name === 'scrcpygate:videohello') {
      return mediaRouteSnapshot();
    }
    return null;
  }

  function videoRecord(kind, level, text, data, stamp) {
    if (!videoRecordAllowed()) return null;
    markLiveRecordScope();
    if (!state.videoRecord) state.videoRecord = [];
    var entry = {
      seq: (state.videoRecordSeq = (state.videoRecordSeq || 0) + 1),
      t: Number.isFinite(stamp) ? stamp : Date.now(),
      kind: String(kind || 'event'),
      level: level === 'warn' || level === 'error' ? level : 'info',
      text: String(text == null ? '' : text),
      data: data && typeof data === 'object' ? data : null
    };
    state.videoRecord.push(entry);
    if (state.videoRecord.length > VIDEO_RECORD_LIMIT) {
      state.videoRecord.splice(0, state.videoRecord.length - VIDEO_RECORD_LIMIT);
    }
    var subs = state.videoRecordSubs || [];
    for (var i = 0; i < subs.length; i++) {
      try { subs[i](entry); } catch (e) {}
    }
    return entry;
  }

  function videoRecordSubscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    if (!state.videoRecordSubs) state.videoRecordSubs = [];
    state.videoRecordSubs.push(fn);
    return function () {
      var list = state.videoRecordSubs || [];
      var index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    };
  }

  function videoRecordEntries() {
    return liveRecordMatchesDevice() ? (state.videoRecord || []).slice() : [];
  }

  function videoRecordClear() {
    state.videoRecord = [];
    state.videoRecordSeq = 0;
    state.videoRecordLastRateAt = 0;
    state.videoRecordLastRateMbps = null;
    lastHealth = null;
    state.recordedRouteKey = '';
    return true;
  }

  function videoRecordStats() {
    var list = liveRecordMatchesDevice() ? (state.videoRecord || []) : [];
    var stats = {
      total: list.length,
      warn: 0,
      error: 0,
      kinds: {},
      since: list.length ? list[0].t : 0,
      until: 0,
      duration_ms: 0,
      last_rate_mbps: state.videoRateMbps || 0,
      device_id: localRecordDeviceId()
    };
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      if (entry.level === 'warn') stats.warn += 1;
      else if (entry.level === 'error') stats.error += 1;
      stats.kinds[entry.kind] = (stats.kinds[entry.kind] || 0) + 1;
      stats.until = Math.max(stats.until, entry.t);
    }
    stats.duration_ms = stats.since && stats.until ? stats.until - stats.since : 0;
    return stats;
  }

  function emptyLocalRecord(deviceId) {
    return {
      device_id: deviceId,
      transport: '', media_route: null, fps: 0, mbps: 0,
      generated_at: new Date().toISOString(),
      stats: { total: 0, warn: 0, error: 0, device_id: deviceId }, entries: []
    };
  }

  function videoRecordJson() {
    var deviceId = localRecordDeviceId();
    if (!liveRecordMatchesDevice()) return emptyLocalRecord(deviceId);
    var route = mediaRouteSnapshot();
    return {
      device_id: deviceId,
      transport: route.media || '',
      media_route: route,
      fps: state.videoFps || 0,
      mbps: state.videoRateMbps || 0,
      generated_at: new Date().toISOString(),
      stats: videoRecordStats(),
      entries: (state.videoRecord || []).map(function (entry) {
        return {
          seq: entry.seq,
          time: new Date(entry.t).toISOString(),
          level: entry.level,
          kind: entry.kind,
          text: entry.text,
          data: entry.data
        };
      })
    };
  }

  var recordLiveScope = null;
  var recordCapturePaused = false;

  // localRecordDeviceId scopes the local diagnostic ring to its active device.
  function localRecordDeviceId() {
    return String(state.videoSocketDevice || state.deviceId || '');
  }

  // liveRecordMatchesDevice prevents a previous device's diagnostics from leaking into the current view.
  function liveRecordMatchesDevice() {
    return !state.authInvalid && recordAdministrator() && (recordLiveScope === null || recordLiveScope === localRecordDeviceId());
  }

  // markLiveRecordScope resets diagnostic buffers when the selected device changes.
  function markLiveRecordScope() {
    var deviceId = localRecordDeviceId();
    if (recordLiveScope === deviceId) return;
    videoRecordClear();
    recordLiveScope = deviceId;
  }

  // Pausing only affects new timeline entries, never playback or control.
  function setRecordPaused(paused) {
    if (!recordAdministrator() || state.authInvalid) return false;
    recordCapturePaused = paused;
    return true;
  }

  function cancelVideoReconnect() {
    var attempt = state.videoRetryAttempt;
    state.videoRetryAttempt = null;
    if (attempt && attempt.timer !== null) window.clearTimeout(attempt.timer);
  }

  function giveUpVideoWatch() {
    var deviceId = state.deviceId;
    cancelVideoReconnect();
    state.viewerStopTerminal = true;
    state.watchActive = false;
    state.videoRetryCount = 0;
    closeControlSocket();
    clearCurrentSession(deviceId, '');
    emitVideoLifecycle('scrcpygate:videofailed');
    if (!state.videoSocket) {
      destroyPlayer();
      state.videoSurfaceReady = false;
    }
  }

  function invalidateAuthentication(announceEvent) {
    if (state.authInvalid) return;
    watchBindingGeneration++;
    state.authInvalid = true;
    state.viewerStopTerminal = true;
    state.watchActive = false;
    cancelVideoReconnect();
    var deviceId = state.deviceId;
    closeVideoSocket(true);
    closeControlSocket();
    recordCapturePaused = false;
    recordLiveScope = null;
    videoRecordClear();
    state.session = null;
    state.viewerToken = null;
    state.deviceId = null;
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:viewer-stopped', {
        detail: { deviceId: deviceId || '', mode: '', reason: 'auth_invalid' }
      }));
    } catch (e) {}
    if (announceEvent !== false) {
      try { document.dispatchEvent(new CustomEvent('scrcpygate:auth-invalid')); } catch (e) {}
    }
  }

  function attemptVideoReconnect(checkAccess) {
    var generation = watchBindingGeneration;
    var deviceId = state.deviceId;
    if (state.videoRetryAttempt || !deviceId || !state.watchActive ||
        state.viewerStopTerminal || state.authInvalid || state.videoSocket) return;

    // A foreground event must not replace a scheduled retry, skip the access
    // check, or request a second one-use reservation while a start is pending.
    var attempt = state.videoRetryAttempt = { timer: null };
    function current() {
      return state.videoRetryAttempt === attempt && generation === watchBindingGeneration &&
        deviceId === state.deviceId && state.watchActive &&
        !state.viewerStopTerminal && !state.authInvalid && !state.videoSocket;
    }

    function retry() {
      if (!current()) return;
      state.videoRetryAttempt = null;
      attemptVideoReconnect();
    }

    function schedule() {
      if (!current()) return;
      if (state.videoRetryCount >= VIDEO_RETRY_DELAYS.length) {
        giveUpVideoWatch();
        return;
      }
      var delay = Math.round(VIDEO_RETRY_DELAYS[state.videoRetryCount] * (0.8 + Math.random() * 0.4));
      attempt.timer = window.setTimeout(function () {
        attempt.timer = null;
        if (!current()) return;
        state.videoRetryCount += 1;
        // mirror/start signs a fresh one-use token; it only starts an encoder
        // if the existing capture has stopped.
        startViewer(deviceId, {}).then(function (payload) {
          if (!current()) return releaseStaleViewer(deviceId, payload);
          if (!payload || !payload.ok) { retry(); return; }
          adoptViewerStopSettings(payload.viewer_stop);
          if (!current()) return releaseStaleViewer(deviceId, payload);
          state.videoRetryAttempt = null;
          openVideoSocket(deviceId, payload.viewer_token || '');
        }).catch(function (error) {
          if (!current()) return;
          var status = error && error.detail && error.detail.status;
          if (status === 401) {
            invalidateAuthentication();
          } else if (status === 403 || status === 404) {
            giveUpVideoWatch();
          } else {
            retry();
          }
        });
      }, delay);
    }

    if (checkAccess && window.ScrcpyGateAccess) {
      window.ScrcpyGateAccess.check().then(function (result) {
        if (!current()) return;
        if (result.blocked) giveUpVideoWatch();
        else schedule();
      }, schedule);
    } else schedule();
  }

  // 浏览器往返缓存(back/forward cache)恢复的页面不会重跑脚本,WebSocket 已死而画面
  // 停留在最后一帧——强制整页重载以重建观看管线。
  window.addEventListener('pageshow', function (event) {
    if (event && event.persisted) window.location.reload();
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.watchActive && !state.viewerStopTerminal && !state.authInvalid && !state.videoSocket) {
      attemptVideoReconnect();
    }
  });
  document.addEventListener('scrcpygate:auth-invalid', function () {
    invalidateAuthentication(false);
  });
  // 空闲/失焦自动停播也进记录：用户报"看着看着断了"时，这两条能直接区分原因。
  ['scrcpygate:viewer-stop-warning', 'scrcpygate:viewer-stopped', 'scrcpygate:viewer-stop-cancelled'].forEach(function (name) {
    document.addEventListener(name, function (event) {
      var detail = (event && event.detail) || {};
      var stopped = name === 'scrcpygate:viewer-stopped';
      var label = stopped ? '观看已停止'
        : (name === 'scrcpygate:viewer-stop-warning' ? '观看即将因空闲自动停止' : '已取消空闲自动停止');
      videoRecord('viewer_stop', stopped ? 'warn' : 'info', label, {
        reason: detail.reason || detail.mode || '',
        minutes: detail.minutes
      });
    });
  });

  /* ---------------- 控制协议管道 ---------------- */

  function setControlOwnership(ok, owner, reason) {
    var hadOwnership = !!state.controlOwnership;
    state.controlOwnership = !!ok;
    if (!ok && window.ViewerPolicy) window.ViewerPolicy.control(0);
    if (hadOwnership !== state.controlOwnership) {
      videoRecord('control', state.controlOwnership ? 'info' : 'warn',
        state.controlOwnership ? '取得设备控制权' : '失去设备控制权',
        { owner: owner ? String(owner) : '' });
      recordMediaRoute(state.controlOwnership ? 'control_acquired' : 'control_released');
    }
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:controlstate', {
        detail: { active: state.controlOwnership, owner: owner ? String(owner) : '', deviceId: state.controlSocketDevice || state.deviceId || '' }
      }));
    } catch (e) {}
    if (!ok) {
      if (state.controlMoveRetryTimer) {
        window.clearTimeout(state.controlMoveRetryTimer);
        state.controlMoveRetryTimer = null;
      }
      state.pendingControlMoves.clear();
      stopControlKeepalive();
      destroyScrcpyInput();
    }
    if (hadOwnership && !ok && reason === 'taken_over') {
      document.dispatchEvent(new CustomEvent('scrcpygate:control-lost', {
        detail: { deviceId: state.controlSocketDevice, owner: owner || '', reason: reason }
      }));
    }
  }
  function stopControlKeepalive() {
    if (state.controlKeepaliveTimer) {
      window.clearInterval(state.controlKeepaliveTimer);
      state.controlKeepaliveTimer = null;
    }
  }
  function startControlKeepalive() {
    if (state.controlKeepaliveTimer) return;
    state.controlKeepaliveTimer = window.setInterval(function () {
      if (!state.controlSocket || state.controlSocket.readyState !== 1) {
        stopControlKeepalive();
        setControlOwnership(false);
        return;
      }
      state.controlSocket.send(JSON.stringify({ type: 'control_keepalive' }));
    }, 30000);
  }

  function destroyScrcpyInput() {
    var wasKeyboardOn = !!state.keyboardOn;
    if (state.scrcpyInput) {
      try { state.scrcpyInput.destroy(); } catch (e) {}
      state.scrcpyInput = null;
    }
    state.keyboardOn = false;
    if (wasKeyboardOn) emitKeyboardState(false);
  }

  function emitKeyboardState(active) {
    state.keyboardOn = !!active;
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:keyboard', {
        detail: { active: state.keyboardOn, deviceId: state.controlSocketDevice || state.deviceId || '' }
      }));
    } catch (e) {}
  }

  function emitControlFailure(message) {
    var detail = String(message || '控制指令发送失败');
    try {
      document.dispatchEvent(new CustomEvent('scrcpygate:controlerror', { detail: { message: detail } }));
    } catch (e) {}
  }

  function controlSend(msg) {
    if (!state.controlSocket || state.controlSocket.readyState !== 1) return false;
    state.controlSocket.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
    return true;
  }

  /* 控制权自愈：画面中断重连后，服务端可能已经把旧 lease 释放掉
     （会话自动停止/超出时长/被管理员释放），此后每个控制事件都会被丢弃并回
     `control_lock ok:false`。客户端必须把服务端回复当权威：
     先自动重新获取一次（重连后不该再让用户手动开控制），拿不到就清掉本地标记，
     让按钮如实显示「获取控制 / 接管控制」。 */
  function recoverControlOwnership() {
    if (!state.controlOwnership) return false;
    if (state.pendingControl) return false;
    var socket = state.controlSocket;
    if (!socket || socket.readyState !== 1) { setControlOwnership(false); return false; }
    var request = { kind: 'acquire', resolve: function () {}, reject: function () {}, timer: null };
    request.timer = window.setTimeout(function () {
      if (state.pendingControl === request) state.pendingControl = null;
      setControlOwnership(false);
    }, 8000);
    state.pendingControl = request;
    if (!controlSend({ type: 'acquire_control', force: false, only_if_free: true })) {
      window.clearTimeout(request.timer);
      if (state.pendingControl === request) state.pendingControl = null;
      setControlOwnership(false);
      return false;
    }
    return true;
  }

  /* 画面重连成功后主动校验一次控制权：keepalive 的回复会走同一个 control_lock
     处理分支，lease 丢了就立刻自愈，而不是等用户下一次触摸才发现没反应。 */
  function revalidateControlOwnership() {
    if (!state.controlOwnership || state.pendingControl) return;
    var socket = state.controlSocket;
    if (!socket || socket.readyState !== 1) return;
    controlSend({ type: 'control_keepalive' });
  }

  // Public lock broadcasts omit the connection ID. Ask this control socket
  // to verify its lease, including when another browser uses the same account.
  document.addEventListener('scrcpygate:control-lock-changed', function (event) {
    var detail = event.detail || {};
    if (String(detail.device_id || '') !== String(state.controlSocketDevice || '')) return;
    revalidateControlOwnership();
  });

  function openControlSocket(deviceId, user) {
    if (state.controlSocket && state.controlSocket.readyState === 1) {
      // 只有同一台设备的控制通道可以复用;复用别的设备会让输入发到旧设备。
      if (String(state.controlSocketDevice || '') === String(deviceId || '')) return Promise.resolve(state.controlSocket);
    }
    closeControlSocket();
    return new Promise(function (resolve) {
      var url = wsBase() + '/ws/devices/' + encodeURIComponent(deviceId) + '/control';
      var ws;
      try { ws = new window.WebSocket(url); } catch (e) { resolve(null); return; }
      state.controlSocket = ws;
      state.controlSocketDevice = deviceId || '';
      ws.binaryType = 'arraybuffer';
      state.controlCurrentUser = user || '';
      var opened = false;
      ws.onopen = function () {
        if (state.controlSocket !== ws) { resolve(null); return; }
        opened = true;
        recordMediaRoute('control_socket_open');
        resolve(ws);
      };
      ws.onmessage = function (event) {
        if (state.controlSocket !== ws) return;
        var msg;
        try { msg = JSON.parse(event.data); } catch (e) { return; }
        if (msg.type === 'hello') {
          linkViewerControl();
          // 控制通道握手带着服务端权威的 lease：不是自己或已无 lease 就不能再显示「有控制权」。
          if (!state.controlCurrentUser) state.controlCurrentUser = currentUsername();
          var helloLock = msg.lock || null;
          var helloOwner = helloLock && helloLock.username ? String(helloLock.username) : '';
          if (state.controlOwnership && (!helloOwner || (state.controlCurrentUser && helloOwner !== state.controlCurrentUser))) {
            setControlOwnership(false, helloOwner);
          }
          return;
        }
        if (msg.type === 'control_lock') {
          if (state.pendingControl && state.pendingControl.kind === 'acquire') {
            var pending = state.pendingControl;
            state.pendingControl = null;
            window.clearTimeout(pending.timer);
            if (msg.ok) {
              setControlOwnership(true);
              startControlKeepalive();
              bindScrcpyInput(deviceId);
              pending.resolve({ ok: true, owner: msg.owner, expires_at: msg.expires_at });
            } else {
              setControlOwnership(false, msg.owner, msg.owner ? 'taken_over' : '');
              pending.resolve({ ok: false, owner: msg.owner, expires_at: msg.expires_at });
            }
            return;
          }
          // 非请求回复：服务端在续租/发送被拒时回 ok:false（lease 已不属于本连接）。
          // 这里不能装作没看见 —— 否则 UI 一直显示「释放控制」但指令全被丢弃。
          if (msg.ok === false) {
            var lostOwner = String(msg.owner || (msg.lock && msg.lock.username) || '');
            if (lostOwner) {
              // A denied lease belongs to another connection even if the
              // username matches. Never automatically take it back.
              setControlOwnership(false, lostOwner, 'taken_over');
              return;
            }
            recoverControlOwnership();
            return;
          }
          if (state.controlOwnership && msg.lock && state.controlCurrentUser && msg.lock.username && msg.lock.username !== state.controlCurrentUser) {
            setControlOwnership(false, msg.lock.username, 'taken_over');
          }
          return;
        }
        if (msg.type === 'control_countdown') {
          window.ViewerPolicy.control(msg.seconds);
          return;
        }
        if (msg.type === 'control_released') {
          if (msg.reason === 'control_idle') document.dispatchEvent(new CustomEvent('scrcpygate:control-idle'));
          setControlOwnership(false);
          if (state.pendingControl && state.pendingControl.kind === 'release') {
            var pendingRelease = state.pendingControl;
            state.pendingControl = null;
            window.clearTimeout(pendingRelease.timer);
            pendingRelease.resolve({ ok: !!msg.ok });
          }
          return;
        }
        if (msg.type === 'control_error' || msg.type === 'error') {
          var message = msg.error || '控制指令发送失败';
          if (state.pendingControl) {
            var pendingErr = state.pendingControl;
            state.pendingControl = null;
            window.clearTimeout(pendingErr.timer);
            pendingErr.reject(new Error(message));
          } else {
            emitControlFailure(message);
          }
        }
      };
      ws.onclose = function (event) {
        if (state.controlSocket !== ws) return;
        if (state.controlSocket === ws) {
          state.controlSocket = null;
          state.controlSocketDevice = '';
        }
        setControlOwnership(false);
        recordMediaRoute('control_socket_closed');
        if (state.pendingControl) {
          var pending = state.pendingControl;
          state.pendingControl = null;
          window.clearTimeout(pending.timer);
          pending.reject(new Error('控制通道已断开'));
        }
        var closeReason = String(event && event.reason || '').toLowerCase();
        if (window.ScrcpyGateAccess && event && (event.code === 1006 || event.code === 4403)) window.ScrcpyGateAccess.check();
        if (event && (event.code === 4401 || (event.code === 4403 && /session|auth|login/.test(closeReason)))) {
          invalidateAuthentication();
        } else if (event && event.code === 4403 && /account/.test(closeReason)) {
          // 到期账户保持登录；视频通道会同时关闭并给出提示。
          try { document.dispatchEvent(new CustomEvent('scrcpygate:account-expired', { detail: { scope: 'control' } })); } catch (e) {}
        }
      };
      ws.onerror = function () {
        if (!opened) { resolve(null); return; }
        try { ws.close(); } catch (e) {}
      };
      window.setTimeout(function () {
        if (!opened) resolve(null);
      }, 5000);
    });
  }

  function closeControlSocket() {
    // 先借用仍有控制权的通道发出最后的抬起事件。
    destroyScrcpyInput();
    if (state.pendingControl) {
      var pending = state.pendingControl;
      state.pendingControl = null;
      window.clearTimeout(pending.timer);
      pending.reject(new Error('控制通道已断开'));
    }
    if (state.controlMoveRetryTimer) {
      window.clearTimeout(state.controlMoveRetryTimer);
      state.controlMoveRetryTimer = null;
    }
    state.pendingControlMoves.clear();
    var hadSocket = !!state.controlSocket;
    if (state.controlSocket) {
      try { state.controlSocket.close(); } catch (e) {}
      state.controlSocket = null;
    }
    state.controlSocketDevice = '';
    stopControlKeepalive();
    setControlOwnership(false);
    if (hadSocket) recordMediaRoute('control_socket_closed');
  }

  // 网络拥堵时每个触点只保留最新位置，恢复发送后逐个送出。
  function flushPendingControlMove() {
    var moves = state.pendingControlMoves;
    var socket = state.controlSocket;
    if (!moves.size) return;
    if (!state.controlOwnership || !socket || socket.readyState !== 1) {
      moves.clear();
      return;
    }
    if (socket.bufferedAmount > CONTROL_MOVE_BUFFER_LIMIT) {
      if (!state.controlMoveRetryTimer) {
        state.controlMoveRetryTimer = window.setTimeout(function () {
          state.controlMoveRetryTimer = null;
          flushPendingControlMove();
        }, CONTROL_MOVE_RETRY_MS);
      }
      return;
    }
    try {
      for (var data of moves.values()) socket.send(data);
      moves.clear();
    } catch (e) {
      setControlOwnership(false);
      emitControlFailure(e && e.message ? e.message : '控制通道发送失败');
    }
  }

  function scrcpyInputDimensions(width, height) {
    var el = state.videoEl;
    var maxSize = state.session && state.session.video ? state.session.video.max_size : 1280;
    var w = Number(width) || Number(el && el.videoWidth) || profileWidth(maxSize);
    var h = Number(height) || Number(el && el.videoHeight) || profileHeight(maxSize);
    return { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) };
  }

  function syncScrcpyInputGeometry(width, height) {
    if (!state.scrcpyInput) return;
    var size = scrcpyInputDimensions(width, height);
    if (state.scrcpyInput.resizeScreen) state.scrcpyInput.resizeScreen(size.width, size.height);
    if (state.scrcpyInput.setViewportRotation) state.scrcpyInput.setViewportRotation(state.videoRotation);
    if (state.scrcpyInput.invalidateGeometry) state.scrcpyInput.invalidateGeometry();
  }

  // Input focus is transient; keyboard actions and control teardown own the toolbar mode.
  function bindScrcpyInput(deviceId) {
    var ScrcpyInputClass = window.ScrcpyInput || (typeof ScrcpyInput !== 'undefined' ? ScrcpyInput : null);
    if (!ScrcpyInputClass) return null;
    var target = state.videoEl && state.videoEl.parentNode ? state.videoEl : (videoCanvas() || videoSurface());
    if (!target) return null;
    if (state.scrcpyInput && state.scrcpyInput.videoElement === target) {
      target.tabIndex = 0;
      syncScrcpyInputGeometry();
      if (state.scrcpyInput.setFullscreenMode) state.scrcpyInput.setFullscreenMode(state.fullscreenMode);
      return state.scrcpyInput;
    }
    destroyScrcpyInput();
    target.tabIndex = 0;
    if (target.style) target.style.touchAction = 'none';
    var size = scrcpyInputDimensions();
    try {
      state.scrcpyInput = new ScrcpyInputClass(function (data) {
        var socket = state.controlSocket;
        if (!state.controlOwnership || !socket || socket.readyState !== 1) return false;
        var bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : null;
        var touch = bytes && bytes[0] === 2 && bytes.length === 32 ? new DataView(data) : null;
        var pointerId = touch && (touch.getUint32(2) + ':' + touch.getUint32(6));
        if (touch && bytes[1] === 2) {
          state.pendingControlMoves.set(pointerId, data);
          flushPendingControlMove();
          return true;
        }
        // Give a pending move a chance before the next important event, but
        // never delay the key, text, touch-down, or touch-up packet itself.
        flushPendingControlMove();
        // Only discard retries for the pointer ending or starting its gesture.
        if (touch) state.pendingControlMoves.delete(pointerId);
        if (!state.controlOwnership || state.controlSocket !== socket) return false;
        try {
          socket.send(data);
          return true;
        } catch (e) {
          setControlOwnership(false);
          emitControlFailure(e && e.message ? e.message : '控制通道发送失败');
          return false;
        }
      }, target, size.width, size.height, false, null, emitControlFailure);
      var input = state.scrcpyInput;
      input.resolveWheelMode = function () {
        var socket = state.controlSocket;
        function stillControls() {
          return state.scrcpyInput === input && state.controlSocket === socket && socket &&
            socket.readyState === 1 && state.controlOwnership && state.controlSocketDevice === deviceId;
        }
        if (!stillControls()) return Promise.resolve(null);
        return apiRequest('/api/devices/' + encodeURIComponent(deviceId) + '/wheel-mode',
          { timeout: 1200, cache: false }).then(function (mode) {
          if (!stillControls()) return null;
          return mode && mode.touch === true;
        }).catch(function (error) {
          return !stillControls() || [401, 403, 404].includes(httpStatus(error)) ? null : false;
        });
      };
      state.scrcpyInput.setKeyboardInputMode(state.keyboardInputMode);
      if (state.scrcpyInput.setViewportRotation) state.scrcpyInput.setViewportRotation(state.videoRotation);
      if (state.scrcpyInput.setFullscreenMode) state.scrcpyInput.setFullscreenMode(state.fullscreenMode);
    } catch (e) {
      state.scrcpyInput = null;
      emitControlFailure('控制输入初始化失败');
    }
    return state.scrcpyInput;
  }

  function currentUsername() {
    try {
      var s = window.ScrcpyGateSession && window.ScrcpyGateSession.current && window.ScrcpyGateSession.current();
      if (s && s.username) return s.username;
    } catch (e) {}
    return '';
  }

  /* HTTP 兜底获取控制权：拿到 lease 后必须补上控制通道与续租心跳，
     否则 90 秒租约会静默过期而 UI 仍显示「有控制权」。 */
  function adoptHttpControlOwnership(deviceId) {
    return openControlSocket(deviceId, currentUsername()).then(function (ws) {
      if (ws) startControlKeepalive();
      return !!ws;
    });
  }

  function controlTakeoverHttp(deviceId) {
    return apiPost('/api/devices/' + encodeURIComponent(deviceId) + '/control/takeover', {}).then(function (r) {
      if (r && r.ok) { setControlOwnership(true); adoptHttpControlOwnership(deviceId); }
      else setControlOwnership(false);
      return { session: Object.assign({}, state.session || {}, { id: deviceId, controller: r && r.ok ? 'self' : (r && r.owner ? 'other' : 'free') }) };
    });
  }

  // An occupied lease, even for this account in another tab, requires explicit takeover.
  function controlAcquireWs(deviceId, onlyIfFree, retried) {
    var generation = watchBindingGeneration;
    function current() {
      return generation === watchBindingGeneration && (!onlyIfFree ||
        (state.watchActive && String(state.deviceId) === String(deviceId) && !state.controlOwnership));
    }
    if (!current()) return Promise.resolve(null);
    return openControlSocket(deviceId, currentUsername()).then(function (ws) {
      if (!current()) return null;
      if (!ws) {
        if (!retried) {
          return new Promise(function (resolve) { window.setTimeout(resolve, 400); }).then(function () {
            return current() ? controlAcquireWs(deviceId, onlyIfFree, true) : null;
          });
        }
        return Promise.reject(new Error('控制通道未连接（可能是网络或权限问题）'));
      }
      if (ws !== state.controlSocket || state.pendingControl) return null;
      return new Promise(function (resolve, reject) {
        state.pendingControl = { kind: 'acquire', resolve: resolve, reject: reject, timer: window.setTimeout(function () {
          state.pendingControl = null;
          reject(new Error('控制请求超时（设备未响应）'));
        }, 8000) };
        controlSend({ type: 'acquire_control', force: false, only_if_free: onlyIfFree });
      }).then(function (r) {
        return { session: Object.assign({}, state.session || {}, { id: deviceId, controller: r && r.ok ? 'self' : (r && r.owner ? 'other' : 'free') }) };
      });
    });
  }

  function controlTakeoverWs(deviceId) {
    return openControlSocket(deviceId, currentUsername()).then(function (ws) {
      if (!ws) return controlTakeoverHttp(deviceId);
      return new Promise(function (resolve, reject) {
        state.pendingControl = { kind: 'acquire', resolve: resolve, reject: reject, timer: window.setTimeout(function () {
          state.pendingControl = null;
          reject(new Error('控制请求超时（设备未响应）'));
        }, 8000) };
        // 服务端只有「管理员 + 显式 force=true」才允许强制接管（见 mirror_websocket 的
        // acquire/takeover 分支）；以前这里从不带 force，管理员点「接管控制」也会被拒。
        controlSend({ type: 'takeover_control', force: currentUserIsAdmin() === true });
      }).then(function (r) {
        return { session: Object.assign({}, state.session || {}, { id: deviceId, controller: r && r.ok ? 'self' : (r && r.owner ? 'other' : 'free') }) };
      });
    });
  }

  function controlReleaseHttp(deviceId) {
    return apiPost('/api/devices/' + encodeURIComponent(deviceId) + '/control/release', {}).then(function () {
      setControlOwnership(false);
      return { session: Object.assign({}, state.session || {}, { id: deviceId, controller: 'free' }) };
    });
  }

  function controlReleaseWs(deviceId) {
    if (!state.controlSocket || state.controlSocket.readyState !== 1) return controlReleaseHttp(deviceId);
    destroyScrcpyInput();
    return new Promise(function (resolve) {
      state.pendingControl = { kind: 'release', resolve: resolve, reject: resolve, timer: window.setTimeout(function () {
        state.pendingControl = null;
        setControlOwnership(false);
        resolve({ ok: true });
      }, 8000) };
      controlSend({ type: 'release_control' });
    }).then(function () {
      setControlOwnership(false);
      return { session: Object.assign({}, state.session || {}, { id: deviceId, controller: 'free' }) };
    });
  }
  // 无条件解绑当前观看:关闭视频与控制通道并清空会话/设备状态。
  var watchBindingGeneration = 0;
  function resetWatchBinding() {
    watchBindingGeneration++;
    if (window.ScrcpyGateRTC) window.ScrcpyGateRTC.discard();
    state.viewerStopTerminal = true;
    closeVideoSocket(true);
    closeControlSocket();
    state.session = null;
    state.viewerToken = null;
    state.deviceId = null;
    state.videoSocketDevice = '';
  }

  function clearCurrentSession(deviceId, clientId) {
    var currentClient = state.session && state.session.client_id;
    if ((clientId && currentClient && String(clientId) !== String(currentClient)) ||
        (deviceId && state.deviceId && String(deviceId) !== String(state.deviceId))) {
      return;
    }
    resetWatchBinding();
  }

  function releaseStaleViewer(deviceId, payload) {
    if (!payload || !payload.viewer_token) return;
    return handlerViewerStop({ body: { deviceId: deviceId, viewerToken: payload.viewer_token } })
      .catch(function () {}); // Unclaimed reservations also expire server-side.
  }

  function handlerSessionsStop(opts) {
    var generation = watchBindingGeneration;
    var params = (opts && opts.params) || {};
    var deviceId = params.deviceId || (opts && opts.body && opts.body.deviceId) || state.deviceId;
    var clientId = params.clientId || params.client_id || (opts && opts.body && (opts.body.clientId || opts.body.client_id));
    if (clientId) {
      if (!deviceId) return Promise.reject(unsupportedError('缺少观看会话所属设备'));
      return apiPost('/api/admin/devices/' + encodeURIComponent(deviceId) + '/viewers/' + encodeURIComponent(clientId) + '/disconnect', {})
        .then(function (payload) {
          if (generation === watchBindingGeneration) clearCurrentSession(deviceId, clientId);
          return payload || { ok: true };
        });
    }
    if (!deviceId) return Promise.reject(unsupportedError('请先选择设备'));
    var stopDevice = params.admin === true || (opts && opts.body && opts.body.stopDevice === true);
    var endpoint = '/api/devices/' + encodeURIComponent(deviceId) + (stopDevice ? '/mirror/stop' : '/mirror/stop-self');
    var body = stopDevice ? {} : {
      client_id: state.session && state.session.client_id || '',
      viewer_token: state.viewerToken || ''
    };
    // Cancel pending starts immediately. A late stop response must not detach the next viewer.
    if (!stopDevice) {
      if (state.deviceId && String(deviceId) !== String(state.deviceId)) return Promise.resolve({ ok: true, stale: true });
      var pending = body.client_id || body.viewer_token ? apiPost(endpoint, body) : Promise.resolve({ ok: true });
      resetWatchBinding();
      return pending;
    }
    return apiPost(endpoint, body).then(function (payload) {
      if (generation === watchBindingGeneration) clearCurrentSession(deviceId, '');
      return payload || { ok: true };
    });
  }

  // 宫格视图专用：只申请观看令牌 / 只结束自己的观看，不触碰单画面会话状态。
  function handlerViewerStart(opts) {
    var body = (opts && opts.body) || {};
    var deviceId = body.deviceId || (opts && opts.params && opts.params.deviceId);
    if (!deviceId) return Promise.reject(new Error('请先选择设备'));
    var request = {};
    if (body.thumbnail === true) {
      request = { profile: 'grid' };
      var requestedFps = Number(body.thumbnailFps);
      if (isFinite(requestedFps) && requestedFps > 0) {
        request.max_fps = Math.max(1, Math.min(30, Math.round(requestedFps)));
      }
    }
    return startViewer(deviceId, request).then(function (payload) {
      return payload || { ok: true };
    });
  }

  function handlerViewerStop(opts) {
    var body = (opts && opts.body) || {};
    var params = (opts && opts.params) || {};
    var deviceId = body.deviceId || params.deviceId;
    if (!deviceId) return Promise.reject(new Error('请先选择设备'));
    return apiPost('/api/devices/' + encodeURIComponent(deviceId) + '/mirror/stop-self', {
      client_id: body.clientId || body.client_id || '',
      viewer_token: body.viewerToken || body.viewer_token || ''
    }).then(function (payload) {
      return payload || { ok: true };
    });
  }

  function handlerSessionsCreate(opts) {
    var body = (opts && opts.body) || {};
    var deviceId = body.deviceId || (opts && opts.params && opts.params.deviceId);
    if (!deviceId) return Promise.reject(new Error('请先选择设备'));
    // 换设备或手动重试时，旧的自动重连不能再接管新会话。
    var previousDevice = state.videoSocketDevice || state.deviceId || '';
    if (previousDevice && (!state.videoSocket || String(previousDevice) !== String(deviceId))) resetWatchBinding();
    var generation = ++watchBindingGeneration;
    var request = startViewer(deviceId, {});
    if (window.ScrcpyGateRTC && (state.publicDevices || []).some(function (d) {
      return d.rtcAvailable && String(d.id) === String(deviceId);
    })) window.ScrcpyGateRTC.prepare(deviceId);
    return request.then(function (payload) {
      if (generation !== watchBindingGeneration) {
        releaseStaleViewer(deviceId, payload);
        return { ok: false, stale: true };
      }
      requireSuccessful(payload, '投屏启动失败');
      if (!payload || !payload.ok) throw new Error('投屏启动失败');
      adoptViewerStopSettings(payload.viewer_stop);
      if (generation !== watchBindingGeneration) {
        releaseStaleViewer(deviceId, payload);
        return { ok: false, stale: true };
      }
      var sess = payload.sessions && payload.sessions[deviceId];
      var adapted = {
        id: deviceId,
        deviceId: deviceId,
        controller: sess && sess.control_lock && sess.control_lock.username
          ? (state.controlOwnership && String(state.controlSocketDevice) === String(deviceId) ? 'self' : 'other')
          : 'free',
        running: !!(sess && sess.running),
        remainingSeconds: payload && payload.remaining_seconds != null ? payload.remaining_seconds : undefined
      };
      state.session = adapted;
      state.deviceId = deviceId;
      openVideoSocket(deviceId, payload.viewer_token || '');
      return { ok: true, session: adapted, viewer_token: payload.viewer_token };
    }).catch(function (err) {
      if (generation === watchBindingGeneration && window.ScrcpyGateRTC) window.ScrcpyGateRTC.discard();
      throw err;
    });
  }

  function handlerSessionsAction(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var action = body.action;
    var deviceId = body.deviceId || params.deviceId || params.id || state.deviceId;
    var inputActions = ['keyboard', 'keyboard_input_mode', 'send_text', 'back', 'home', 'tasks',
      'volume_up', 'volume_down', 'notification_panel', 'settings_panel', 'collapse_panels'];
    if (inputActions.indexOf(action) >= 0) {
      if (!state.controlOwnership) return Promise.reject(new Error('请先获取控制权'));
      if (!deviceId || String(deviceId) !== String(state.controlSocketDevice || '')) {
        return Promise.reject(new Error('控制设备已变化，请重新获取控制权'));
      }
      if (!state.controlSocket || state.controlSocket.readyState !== 1) {
        return Promise.reject(new Error('控制通道不可用，请重新获取控制权'));
      }
    }
    if (action === 'stop-device-stream') {
      var current = window.ScrcpyGateSession && window.ScrcpyGateSession.current && window.ScrcpyGateSession.current();
      var isAdmin = !!current && (current.roleKey === 'admin' || current.role === '管理员' || current.isAdmin === true);
      if (!isAdmin) return Promise.reject(new Error('管理员权限 required'));
      var stopGeneration = watchBindingGeneration;
      return apiPost('/api/devices/' + encodeURIComponent(deviceId) + '/mirror/stop', {}).then(function (payload) {
        if (stopGeneration !== watchBindingGeneration) return { stale: true };
        clearCurrentSession(deviceId, '');
        try { document.dispatchEvent(new CustomEvent('scrcpygate:session-stopped', { detail: { deviceId: deviceId, admin: true } })); } catch (e) {}
        return Object.assign({ session: null }, payload || {});
      });
    }
    if (action === 'keyboard') {
      if (!state.controlOwnership) return Promise.reject(new Error('请先获取控制权'));
      if (body.enabled) {
        var input = bindScrcpyInput(deviceId);
        if (!input) return Promise.reject(new Error('控制输入不可用'));
        if (!input.openKeyboard || input.openKeyboard() === false) {
          emitKeyboardState(false);
          return Promise.reject(new Error('无法打开键盘，请再次点击键盘按钮'));
        }
      } else if (state.scrcpyInput && state.scrcpyInput.closeKeyboard) {
        state.scrcpyInput.closeKeyboard(true);
      }
      emitKeyboardState(!!body.enabled);
      return Promise.resolve({ ok: true, session: state.session });
    }
    if (action === 'keyboard_input_mode') {
      if (!state.controlOwnership) return Promise.reject(new Error('请先获取控制权'));
      var modeInput = bindScrcpyInput(deviceId);
      if (!modeInput) return Promise.reject(new Error('控制输入不可用'));
      modeInput.setKeyboardInputMode(body.mode);
      state.keyboardInputMode = body.mode;
      return Promise.resolve({ ok: true, session: state.session });
    }
    if (action === 'send_text') {
      // 工作台「文本输入」：中文等非 ASCII 文本无法经 scrcpy 文本注入送达设备，
      // 由输入层分流到设备剪贴板 + 粘贴键（见 ScrcpyInput.sendText）。
      if (!state.controlOwnership) return Promise.reject(new Error('请先获取控制权'));
      var sendInput = bindScrcpyInput(deviceId);
      var sendValue = body.text == null ? '' : String(body.text);
      if (!sendValue) return Promise.reject(new Error('请输入要发送的文本'));
      if (!sendInput || !sendInput.sendText) return Promise.reject(new Error('控制输入不可用'));
      try {
        if (sendInput.sendText(sendValue) === false) throw new Error('控制通道不可用，文本未发送');
      } catch (e) { return Promise.reject(e); }
      return Promise.resolve({ ok: true, session: state.session });
    }
    if (['back', 'home', 'tasks', 'volume_up', 'volume_down', 'notification_panel', 'settings_panel', 'collapse_panels'].indexOf(action) >= 0) {
      var actionInput = bindScrcpyInput(deviceId);
      if (!actionInput || !actionInput.sendDeviceAction) {
        return Promise.reject(new Error('控制输入不可用'));
      }
      try {
        if (!actionInput.sendDeviceAction(action)) throw new Error('控制指令未发送，请检查控制连接');
      } catch (e) { return Promise.reject(e); }
      return Promise.resolve({ ok: true, session: state.session });
    }
    return Promise.resolve({ ok: true, session: state.session });
  }

  function handlerControlAcquire(opts) {
    var params = (opts && opts.params) || {};
    var deviceId = params.deviceId || params.id || state.deviceId;
    if (!deviceId) return Promise.reject(new Error('请先选择设备'));
    return controlAcquireWs(deviceId, params.onlyIfFree === true);
  }

  function handlerControlTakeover(opts) {
    var params = (opts && opts.params) || {};
    var deviceId = params.deviceId || params.id || state.deviceId;
    if (!deviceId) return Promise.reject(new Error('请先选择设备'));
    return controlTakeoverWs(deviceId);
  }

  function handlerControlRelease(opts) {
    var params = (opts && opts.params) || {};
    var deviceId = params.deviceId || params.id || state.deviceId;
    return controlReleaseWs(deviceId);
  }

  const handlers = {
    'sessions.create': handlerSessionsCreate,
    'sessions.viewer.start': handlerViewerStart,
    'sessions.viewer.stop': handlerViewerStop,
    'sessions.stop': handlerSessionsStop,
    'sessions.action': handlerSessionsAction,
    'sessions.control.acquire': handlerControlAcquire,
    'sessions.control.takeover': handlerControlTakeover,
    'sessions.control.release': handlerControlRelease,
  };
  const publicApi = {
    rawV2SequenceIsNewer: rawV2SequenceIsNewer,
    // 管理员排查用的基础投屏事件（只存在本机浏览器内存里）。
    videoRecord: {
      entries: videoRecordEntries,
      subscribe: videoRecordSubscribe,
      clear: videoRecordClear,
      setPaused: setRecordPaused,
      stats: videoRecordStats,
      json: videoRecordJson,
      push: videoRecord,
      limit: VIDEO_RECORD_LIMIT
    },
    suspendWatchForSwitch: resetWatchBinding,
    setVideoRotation: setVideoRotation,
    setFullscreenMode: setFullscreenMode,
    refreshVideoLayout: updateVideoRotationLayout,
    getVideoSourceDimensions: videoSourceDimensions,
    videoReconnect: { retryDelays: VIDEO_RETRY_DELAYS.slice(), stableMs: VIDEO_STABLE_MS }
  };
  return { handlers, publicApi };
};

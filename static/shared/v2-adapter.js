// 通用请求适配器。页面按需加载投屏、账户和 ALAS 模块。
(function (window, document) {
  'use strict';

  var Api = window.ScrcpyGateApi;
  if (!Api || !window.ScrcpyGateConfig) return;

  var BUILTIN_PRESETS = ['smooth', 'balanced', 'sharp', 'low_latency'];
  var RESOLUTION_CAPS = [
    { value: 640, label: '360p', description: '640 x 360' },
    { value: 854, label: '480p', description: '854 x 480' },
    { value: 960, label: '540p', description: '960 x 540' },
    { value: 1280, label: '720p', description: '1280 x 720' },
    { value: 1600, label: '900p', description: '1600 x 900' },
    { value: 1920, label: '1080p', description: '1920 x 1080' }
  ];

  var state = {
    session: null,          // 当前投屏会话(适配后)
    deviceId: null,         // 当前设备公共 id
    videoSocketDevice: '',  // 视频通道当前绑定的设备公共 id(换设备时据此重置控制)
    viewerToken: null,
    videoSocket: null,
    rtcViewer: null,
    rtcActive: false,
    rtcFallback: false,
    rtcStats: null,
    rtcPath: null,
    rtcEpoch: null,
    rtcFallbackReason: null,
    videoUpstream: null,
    recordedRouteKey: '',
    controlSocket: null,
    controlSocketDevice: '',// 控制通道当前绑定的设备公共 id(绝不复用其它设备的控制通道)
    controlOwnership: false,
    controlKeepaliveTimer: null,
    controlCurrentUser: '',
    scrcpyInput: null,
    keyboardOn: false,
    keyboardInputMode: 'local',
    jmuxer: null,
    videoEl: null,
    videoRotation: 0,
    fullscreenMode: false,
    videoWidth: 0,
    videoHeight: 0,
    videoDimensionsAuthoritative: false,
    videoSurfaceReady: false,
    videoFrameReady: false,
    videoPlaying: false,
    deviceNameMap: {},      // 设备名 -> { publicId, internalId, address }
    deviceRefMap: {},       // 公共/内部设备 ID -> { publicId, internalId, address, name }
    adminDeviceCache: [],
    publicDevices: [],
    publicDevicesStale: false,
    publicDevicesStaleAt: 0,
    userRole: '',
    alasEnabled: null,
    workbenchAlasVisible: true,
    workbenchFeatures: null,   // 投屏管理下发的功能开关；null = 未知（全部启用）
    workbenchLayout: null,     // 投屏管理下发的底部菜单编排；null = 未知（默认排布）
    alasRelationsMap: {},   // relationId -> { username, configName }
    pendingControl: null,   // { resolve, reject, timer }
    watchActive: false,     // 观看意图:断线后据此自动重连
    videoRetryAttempt: null,
    videoRetryCount: 0,
    rawV2Sequence: 0,
    rawV2SequenceSeen: false,
    rawV2KeyframeSeen: false,
    // 关键帧门控：新解码器（刚重建/刚连接）或序列跳号之后，必须先收到关键帧才能
    // 继续喂包。把缺少参考帧的 P 帧喂进解码器会直接输出黑/绿屏（宫格
    // mirror-grid.js 有同样的门控，这里是同一语义）。
    rawV2AwaitingKeyframe: false,
    rawV2LastFedSequence: 0,
    rawV2LastFedSequenceSeen: false,
    rawV2KeyframeRequestAt: 0,
    // 投屏实时记录：事件环形缓冲 + 订阅者（管理员面板实时渲染）。
    videoRecord: [],
    videoRecordSeq: 0,
    videoRecordSubs: [],
    videoRecordLastRateAt: 0,
    videoRecordLastRateMbps: null,
    videoRecordLastSize: '',
    rawV2ConfigGeneration: 0,
    rawV2ConfigGenerationSeen: false,
    rawV2Transport: '',
    rawV2PacketUnit: '',
    rawV2ProtocolVersion: null,
    videoRateStartedAt: 0,
    videoRateFirstAt: 0,
    videoRateHistory: [],
    videoRateBytes: 0,      // 当前统计窗口内收到的视频字节数
    videoRateFrames: 0,     // 当前统计窗口内收到的帧数（算实测帧率）
    videoFps: 0,            // 最近一个窗口的接收帧率
    videoRateMbps: 0,       // 最近一次实测码率(Mbps, 一位小数)
    videoRateTimer: null,
    playerRecoveryTimer: null,
    firstFrameTimer: null,
    firstFrameRecoveryCount: 0,
    videoFrameRevealTimer: null,
    videoFrameCallbackId: null,
    staleVideoEl: null,
    videoTransition: null,
    staleVideoRetireTimer: null,
    videoOrientation: '',
    pendingControlMoves: new Map(),
    controlMoveRetryTimer: null,
    videoLatencyTimer: null,
    videoLatencyLastSeekAt: 0,
    videoLatencyRecovering: false,
    viewerStopSettings: {
      viewer_hidden_stop_enabled: true,
      viewer_hidden_stop_minutes: 5,
      viewer_blur_stop_enabled: false,
      viewer_blur_stop_minutes: 10,
      viewer_stop_settings_synced: false
    },
    viewerStopTerminal: false,
    authInvalid: false
  };

  var VIEWER_STOP_DEFAULTS = {
    viewer_hidden_stop_enabled: true,
    viewer_hidden_stop_minutes: 5,
    viewer_blur_stop_enabled: false,
    viewer_blur_stop_minutes: 10,
    viewer_stop_settings_synced: false
  };
  // Keep MSE catch-up from turning normal append jitter into a seek loop.
  // The lower threshold clears recovery hysteresis after the playhead is near
  // the live tail; the upper threshold is the only point at which a seek is
  // allowed.  Values are deliberately bounded and protocol-independent.
  //
  // 这些播放端旋钮按**预设档位**取值：默认档严格保持历史数值（回归风险为零），
  // 只有明确选了 low_latency 的会话才把 MSE 尾巴与追赶阈值一起收紧 —— 用「网络抖动时
  // 更容易出现轻微卡顿」换更低的端到端延迟。这正是「低延迟」这个名字应该代表的东西：
  // 服务端的 i-frame-interval=1 / raw 传输 / tcp_nodelay 已经全档位拉满、没有剩余空间，
  // 播放缓冲是唯一还有实际收益的旋钮。
  var DEFAULT_LATENCY_TUNING = {
    maxDelayMs: 500,
    seekThresholdSeconds: 0.5,
    recoverySeconds: 0.12,
    seekCooldownMs: 1000
  };
  var PROFILE_LATENCY_TUNING = {
    low_latency: { maxDelayMs: 250, seekThresholdSeconds: 0.25, recoverySeconds: 0.06, seekCooldownMs: 800 }
  };
  function latencyTuningFor(profile) {
    var override = PROFILE_LATENCY_TUNING[String(profile || '').trim().toLowerCase()];
    if (!override) return DEFAULT_LATENCY_TUNING;
    return {
      maxDelayMs: override.maxDelayMs,
      seekThresholdSeconds: override.seekThresholdSeconds,
      recoverySeconds: override.recoverySeconds,
      seekCooldownMs: override.seekCooldownMs
    };
  }
  // 档位可能在会话存续期间改变（换画质会重建会话），所以按需重算并缓存。
  function currentLatencyTuning() {
    var profile = state.session && state.session.video ? state.session.video.profile : '';
    var key = String(profile || '').trim().toLowerCase();
    if (state.latencyTuning && state.latencyTuningKey === key) return state.latencyTuning;
    state.latencyTuningKey = key;
    state.latencyTuning = latencyTuningFor(key);
    return state.latencyTuning;
  }
  /* ---------------- 基础工具 ---------------- */

  const {pad2, timestampDate, fmtTs, dateStr} = window.ScrcpyGateSession;
  function toEpoch(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' || /^[+-]?\d+(?:\.\d+)?$/.test(String(value).trim())) {
      var numeric = Number(value);
      if (!isFinite(numeric)) return null;
      return Math.floor(Math.abs(numeric) >= 1000000000000 ? numeric / 1000 : numeric);
    }
    var m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() / 1000);
    var d = new Date(String(value).replace(' ', 'T'));
    return isNaN(d.getTime()) ? null : Math.floor(d.getTime() / 1000);
  }
  /* 账户到期用的是「日历日」语义：选 2026-03-10 表示保到当天结束。
     服务端判定 expires_at <= now，若按本地零点发送，当天 00:00 就失效、
     界面还写着「今天到期」。这里按本地 23:59:59 发送（其它输入仍走 toEpoch）。 */
  function expiryEpoch(value) {
    var m = String(value == null ? '' : value).trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return toEpoch(value);
    return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime() / 1000);
  }
  /* 「剩余天数」必须按日历日算，不能拿时长去除 86400：
     到期时间按本地 23:59:59 存（见 expiryEpoch），时长里总带一个不足一天的零头，
     Math.ceil 会把 30 天读成 31 天（编辑弹窗按日历日算，于是列表比弹窗多一天）。
     取本地年月日做差，跨 DST 与「按零点存储的旧数据」都稳定。 */
  function localDayIndex(date) {
    return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
  }
  function calendarDaysUntil(value) {
    var date = timestampDate(value);
    return date ? localDayIndex(date) - localDayIndex(new Date()) : null;
  }
  function wsBase() {
    var proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    return proto + window.location.host;
  }
  function apiRequest(path, opts) {
    opts = opts || {};
    var method = String(opts.method || 'GET').toUpperCase();
    var body = opts.body;
    return Api.request(path, {
      method: method,
      query: opts.query,
      body: body,
      timeout: opts.timeout || 20000,
      force: opts.force === true,
      cache: opts.cache,
      coalesce: opts.coalesce
    });
  }

  function apiGet(path, query) { return apiRequest(path, { query: query }); }
  function apiPost(path, body) { return apiRequest(path, { method: 'POST', body: body }); }
  function apiPut(path, body) { return apiRequest(path, { method: 'PUT', body: body }); }
  function apiDelete(path) { return apiRequest(path, { method: 'DELETE' }); }

  function httpStatus(error) {
    return Number(error && error.detail && error.detail.status) || 0;
  }
  function requireSuccessful(payload, fallback) {
    if (!payload || payload.ok !== false) return payload;
    var detail = payload.error || payload.detail || fallback || '请求未完成';
    var err = new Error(detail);
    err.code = 'HTTP_ERROR';
    err.name = 'ScrcpyGateApiError';
    err.detail = { status: Number(payload.status_code) || 502, payload: { detail: detail } };
    throw err;
  }

  /* ---------------- 画质 ---------------- */

  function bpsToMbps(bps) { return Math.round((Number(bps) || 0) / 100000) / 10; }
  function profileWidth(maxSize) { return Number(maxSize) || 1280; }
  function profileHeight(maxSize) { return Math.round(profileWidth(maxSize) * 9 / 16); }
  // Tier labels describe the configured cap, not the actual encoded dimensions.
  function profileLabel(maxSize) {
    var edge = profileWidth(maxSize);
    for (var i = 0; i < RESOLUTION_CAPS.length; i++) {
      if (RESOLUTION_CAPS[i].value === edge) return RESOLUTION_CAPS[i].label;
    }
    return '长边上限 ' + edge + 'px';
  }
  // 预设帧率由服务端限制在 15..240(与画质页三个输入框的 min/max 一致),所以 0 只可能
  // 来自字段缺失或早期数据。这里只在"没有帧率"时兜底为 30,不再把 0 显示成一个帧率。
  function profileDisplayName(profile, details) {
    var key = String(profile || '').trim();
    var labels = { grid: '宫格预览', smooth: '流畅', balanced: '均衡', sharp: '高清', low_latency: '低延迟' };
    if (details && details.label) return String(details.label);
    if (labels[key]) return labels[key];
    if (!key || key === 'custom') return '自定义';
    if (key.indexOf('custom_') === 0) {
      var spec = details || {};
      var size = Number(spec.max_size || 0);
      var fps = Number(spec.max_fps || 0);
      if (size && fps) return '自定义 ' + profileLabel(size) + ' · ' + fps + 'fps';
      return '自定义预设';
    }
    return key;
  }
  function resModeOf(maxSize) {
    var w = profileWidth(maxSize);
    return w + 'x' + Math.round(w * 9 / 16);
  }
  function targetVideoMbps(video) {
    var encoder = video && video.encoder;
    var bits = Number(encoder && encoder.bitrate != null ? encoder.bitrate : video && video.video_bit_rate);
    return Number.isFinite(bits) && bits > 0 ? bits / 1000000 : null;
  }
  function adaptQuality(video) {
    if (!video) return null;
    var targetMbps = targetVideoMbps(video);
    return {
      name: profileDisplayName(video.profile, video),
      id: video.profile || '',
      encoder: video.encoder || null,
      autoBudgetObservedUs: video.auto_budget_observed_us,
      autoBudgetEpoch: video.auto_budget_epoch,
      targetMbps: targetMbps,
      requestedMbps: Number(video.video_bit_rate) / 1000000,
      requestedSize: Number(video.max_size),
      requestedFps: Number(video.max_fps),
      meta: profileLabel(video.encoder && video.encoder.max_size || video.max_size) + ' · ' +
        (targetMbps === null ? '—' : targetMbps + ' Mbps')
    };
  }
  function streamModeToPage(mode) {
    if (mode === 'protocol') return 'protocol';
    if (mode === 'legacy') return 'legacy';
    return 'rawV2';
  }
  function pageModeToServer(mode) {
    if (mode === 'protocol') return 'protocol';
    if (mode === 'legacy') return 'legacy';
    return 'raw';
  }
  function bandwidthTierDefaults() {
    return [
      { key: '2mbps', label: '2 Mbps', description: '低带宽 · 流畅优先' },
      { key: '5mbps', label: '5 Mbps', description: '均衡 · 推荐' },
      { key: '10mbps', label: '10 Mbps', description: '高清 · 更高码率' },
      { key: '20mbps', label: '20 Mbps', description: '超清 · 最高画质' }
    ];
  }

  // 管理端与工作台都使用 Go 返回的同一份预设目录。
  function presetItems(catalog) {
    return catalog.map(row => ({
      id: row.id,
      presetId: row.id,
      name: row.display_name,
      displayName: row.display_name,
      width: row.width,
      height: row.height,
      fps: row.fps,
      bitrate: row.bitrate_mbps,
      builtin: row.builtin,
      readonly: row.readonly,
      system: row.builtin,
      editable: row.editable,
      fullscreenOnly: row.fullscreen_only,
      projectionAllowed: row.projection_allowed,
      fullscreenAllowed: row.fullscreen_allowed,
      enabled: row.enabled,
      maxRes: 'none'
    }));
  }

  // 读取与保存共用完整的画质响应。
  function buildQualityPayload(prefs) {
    var defaults = prefs.defaults || prefs.effective || {};
    var effective = prefs.effective || prefs.preferences || defaults;
    var emergencyPreset = prefs.emergency_preset || prefs.emergencyPreset || null;
    var usingEmergency = prefs.using_emergency_preset === true
      || prefs.usingEmergencyPreset === true
      || String(defaults.profile || '').toLowerCase() === 'emergency'
      || String(effective.profile || '').toLowerCase() === 'emergency';
    var viewerStop = normalizedViewerStopSettings(prefs);
    adoptViewerStopSettings(viewerStop);
    var defaultPreset = prefs.default_preset_id || prefs.default_preset || '';
    var maxSize = Number(effective.max_size) || 1280;
    var fps = Number(effective.max_fps) || 30;
    var enabledModes = prefs.enabled_stream_modes || ['raw'];
    if (!Array.isArray(enabledModes)) {
      enabledModes = String(enabledModes || 'raw').split(',').map(function (mode) { return mode.trim(); }).filter(Boolean);
    }
    var rawV2Enabled = enabledModes.indexOf('raw') >= 0;
    var protocolEnabled = enabledModes.indexOf('protocol') >= 0;
    var legacyEnabled = enabledModes.indexOf('legacy') >= 0;
    var selected = effective.profile || '';
    // Emergency is a runtime-only fallback and must never look like a
    // selectable preset in the management editor.
    if (selected === 'custom' || selected === 'auto' || String(selected).toLowerCase() === 'emergency') selected = '';
    var sessionMinutes = parseInt(prefs.max_session_minutes, 10);
    if (isNaN(sessionMinutes) || sessionMinutes < 0) sessionMinutes = 0;
    // 显示单位：整小时用小时档，其余用分钟档，保证回显与保存往返一致。
    var sessionValue = sessionMinutes;
    var sessionUnit = 'min';
    if (sessionMinutes > 0 && sessionMinutes % 60 === 0) {
      sessionValue = sessionMinutes / 60;
      sessionUnit = 'h';
    }
    var config = {
      resMode: resModeOf(maxSize),
      customW: profileWidth(maxSize),
      customH: profileHeight(maxSize),
      fps: fps,
      bitrate: bpsToMbps(effective.video_bit_rate),
      rawV2: rawV2Enabled,
      protoAvail: protocolEnabled,
      legacyAvail: legacyEnabled,
      defaultMode: streamModeToPage(effective.scrcpy_stream_mode || 'raw'),
      fullscreenQuality: prefs.fullscreen_profile || '',
      defaultPreset: defaultPreset,
      viewer_focus_enabled: viewerStop.viewer_focus_enabled,
      viewer_focus_grace_seconds: viewerStop.viewer_focus_grace_seconds,
      viewer_focus_timeout_seconds: viewerStop.viewer_focus_timeout_seconds,
      viewer_focus_reset_seconds: viewerStop.viewer_focus_reset_seconds,
      viewer_idle_minutes: viewerStop.viewer_idle_minutes,
      control_idle_minutes: viewerStop.control_idle_minutes,
      viewer_warning_seconds: viewerStop.viewer_warning_seconds,
      viewer_grid_idle_enabled: viewerStop.viewer_grid_idle_enabled,
      viewer_control_renew_enabled: viewerStop.viewer_control_renew_enabled,
      sessionLimitH: String(sessionValue),
      sessionLimitUnit: sessionUnit,
      viewerHiddenStopEnabled: viewerStop.viewer_hidden_stop_enabled,
      viewerHiddenStopMin: viewerStop.viewer_hidden_stop_minutes,
      viewerBlurStopEnabled: viewerStop.viewer_blur_stop_enabled,
      viewerBlurStopMin: viewerStop.viewer_blur_stop_minutes,
      viewerStopSettingsSynced: false
    };
    var items = presetItems(prefs.preset_catalog);
    var configuredSelected = prefs.selected_preset_id || prefs.selectedPresetId || '';
    if (configuredSelected && items.some(function (item) { return item.id === String(configuredSelected); })) selected = String(configuredSelected);
    var selectedItem = items.filter(function (item) { return item.id === selected; })[0];
    if (selectedItem) {
      config.resMode = String(selectedItem.width) + 'x' + String(selectedItem.height);
      config.customW = selectedItem.width;
      config.customH = selectedItem.height;
      config.fps = selectedItem.fps;
      config.bitrate = selectedItem.bitrate;
    }
    return {
      limits: prefs.limits || {},
      presets: { items: items },
      builtinPresets: items.filter(function (p) { return p.builtin; }),
      customPresets: items.filter(function (p) { return !p.builtin; }),
      config: config,
      settings: config,
      params: config,
      selectedPresetId: selected,
      presetId: selected,
      rawV2: rawV2Enabled,
      protoAvail: protocolEnabled,
      legacyAvail: legacyEnabled,
      defaultMode: streamModeToPage(effective.scrcpy_stream_mode || 'raw'),
      fullscreenQuality: prefs.fullscreen_profile || '',
      defaultPreset: defaultPreset,
      default_preset: defaultPreset,
      default_preset_id: defaultPreset,
      enabled_presets: Array.isArray(prefs.enabled_presets) ? prefs.enabled_presets.slice() : BUILTIN_PRESETS.slice(),
      bandwidth_preset: prefs.bandwidth_preset || '',
      bandwidth_profile: prefs.bandwidth_profile || null,
      bandwidth_profile_id: prefs.bandwidth_profile_id || '',
      max_size_limit: Number(prefs.max_size_limit || 1920),
      viewer_hidden_stop_enabled: viewerStop.viewer_hidden_stop_enabled,
      viewer_hidden_stop_minutes: viewerStop.viewer_hidden_stop_minutes,
      viewer_blur_stop_enabled: viewerStop.viewer_blur_stop_enabled,
      viewer_blur_stop_minutes: viewerStop.viewer_blur_stop_minutes,
      viewer_stop_settings_synced: viewerStop.viewer_stop_settings_synced,
      bandwidth_presets: prefs.bandwidth_presets || bandwidthTierDefaults(),
      // 带宽档位对应的内置预设目标值(后端 BANDWIDTH_RECOMMENDATIONS),供保存前的确认框预览。
      bandwidth_recommendations: prefs.bandwidth_recommendations || {},
      resolution_cap_options: prefs.resolution_cap_options || RESOLUTION_CAPS,
      using_emergency_preset: usingEmergency,
      usingEmergencyPreset: usingEmergency,
      emergency_preset: emergencyPreset,
      emergencyPreset: emergencyPreset,
      status: { ok: true, status: 'healthy', mode: effective.scrcpy_stream_mode || 'raw', message: '' }
    };
  }

  /* ---------------- 设备/会话 ---------------- */

  // Group for filters, tri-state availability for controls, precise label for display.
  function deviceConnection(d) {
    var raw = String(d.adb_state || d.state || d.status_label || d.status || 'unknown').trim().toLowerCase();
    function result(status, label) {
      var pending = status === 'connecting' || status === 'unknown';
      return { status: status, online: pending ? null : status === 'online', connectionLabel: label };
    }
    if (d.enabled === false || raw === 'disabled') return result('disabled', '已禁用');
    if (['device', 'connected', 'online', 'ready'].includes(raw)) return result('online', '在线');
    if (['checking', 'connecting'].includes(raw)) return result('connecting', '检查中');
    if (['network_unreachable', 'unreachable', 'timeout'].includes(raw)) return result('offline', '网络不可达');
    if (['disconnected', 'offline', 'missing'].includes(raw)) return result('offline', '离线');
    if (raw === 'unauthorized') return result('check-fail', '等待设备授权');
    if (raw === 'unknown' && !d.last_checked_at && !d.last_error) return result('unknown', '未检查');
    return result('check-fail', '检测失败');
  }
  function lockUsername(sess) {
    var lock = sess && sess.control_lock;
    return lock && lock.username ? lock.username : '';
  }
  function adaptDevice(d, adminById, liveViewerMap, alasByDevice) {
    var sess = d.session || null;
    var admin = adminById ? (adminById[d.id] || adminById[d.device_id] || null) : null;
    var lockUser = lockUsername(sess);
    var latency = d.latency_ms;
    var adb = (admin && (admin.address || admin.adb)) || d.address || d.adb || '';
    var publicId = d.public_id || d.id || d.device_id;
    var alasBinding = alasByDevice && (alasByDevice[publicId] || alasByDevice[d.id] || alasByDevice[d.device_id]);
    var video = sess && sess.video ? sess.video : null;
    var quality = adaptQuality(video);
    var watchSessions = [];
    var liveViewers = liveViewerMap && (liveViewerMap[d.id] || liveViewerMap[d.device_id]) || [];
    if (liveViewers.length) {
      watchSessions = liveViewers.map(function (viewer) {
        return {
          role: viewer.has_control ? 'control' : 'watch',
          name: viewer.username || '—',
          client: viewer.client_id || '—',
          since: fmtTs(viewer.connected_at),
          latency: latency,
          drops: Number(viewer.drops || 0)
        };
      });
    }
    if (sess && !liveViewers.length) {
      var clients = Number(sess.clients) || 0;
      if (lockUser) {
        watchSessions.push({ role: 'control', name: lockUser, client: '—', since: fmtTs(sess.control_lock.acquired_at), latency: latency });
      }
      var watchers = Math.max(0, clients - (lockUser ? 1 : 0));
      for (var i = 0; i < watchers; i++) {
        watchSessions.push({ role: 'watch', name: '观看端 ' + (i + 1), client: '—', since: '—', latency: latency });
      }
    }
    var out = {
      id: d.id,
      device_id: d.device_id || d.id,
      name: d.name || d.display_name || 'Device',
      displayName: d.display_name || d.name,
      enabled: d.enabled !== false,
      ...deviceConnection(d),
      rtcAvailable: d.rtc_available === true,
      adb: adb,
      codec: (admin && admin.codec) || d.codec || null,
      address: adb,
      latency: latency,
      heartbeat: fmtTs(d.last_seen_at || d.last_checked_at),
      viewers: sess ? (Number(sess.clients) || 0) : 0,
      viewerCount: sess ? (Number(sess.clients) || 0) : 0,
      controller: lockUser || null,
      controllerName: lockUser || null,
      streaming: !!(sess && sess.running),
      mirroring: !!(sess && sess.running),
      permission: d.can_view !== false,
      noPermission: d.can_view === false,
      sessions: watchSessions,
      quality: quality,
      alasCfg: alasBinding ? alasBinding.config_name : null,
      alasConfig: alasBinding ? alasBinding.config_name : null,
      alasStatus: alasBinding ? '已关联' : '未加载',
      lastError: admin ? (admin.last_error || '') : String(d.last_error || ''),
      lastOfflineReason: null,
      // 控制权限与 ADB 细节在无 admin 映射时也带上（仪表盘的设备行要用）：
      // 只读设备与离线原因原本在快照路径上会被丢掉。
      canControl: d.can_control !== false,
      viewOnly: d.can_control === false,
      adbDetail: admin ? (admin.adb_detail || '') : String(d.adb_detail || '')
    };
    if (admin) {
      out.internalId = admin.id;
    }
    return out;
  }

  // Apply only the role-scoped fields in the current gateway snapshot.
  function applyDeviceSnapshot(payload) {
      var user = payload.user || {};
      var admin = user.role === 'admin' || user.is_admin === true;
      state.userRole = admin ? 'admin' : 'user';
      var visible = payload.workbench_alas_visible !== false;
      if (visible !== state.workbenchAlasVisible) {
        state.workbenchAlasVisible = visible;
        window.dispatchEvent(new CustomEvent('scrcpygate:workbench-alas-visibility', { detail: { visible } }));
      }
      var enabled = payload.alas_enabled !== false;
      if (enabled !== state.alasEnabled) {
        state.alasEnabled = enabled;
        window.dispatchEvent(new CustomEvent('scrcpygate:workbench-alas-availability', { detail: { enabled } }));
      }
      var features = workbenchFeatureFlags(payload.workbench_features);
      var layout = workbenchMenuLayout(payload.workbench_layout);
      if (!sameFeatureFlags(features, state.workbenchFeatures) || !sameWorkbenchLayout(layout, state.workbenchLayout)) {
        state.workbenchFeatures = features;
        state.workbenchLayout = layout;
        window.dispatchEvent(new CustomEvent('scrcpygate:workbench-features', { detail: { features, layout } }));
      }
      var devices = payload.devices || [];
      var sessions = payload.sessions || {};
      var adminList = admin && payload.admin_devices || [];
      var alasAssignments = admin && payload.alas_assignments || [];
      var viewers = admin && payload.admin_sessions || [];
      var liveViewerMap = {};
      viewers.forEach(function (viewer) {
        var key = String(viewer.device_id || '');
        if (!key) return;
        if (!liveViewerMap[key]) liveViewerMap[key] = [];
        liveViewerMap[key].push(viewer);
      });
      var adminById = {};
      var refMap = {};
      adminList.forEach(function (ad) {
        var internalId = ad.id || ad.device_id;
        var publicId = ad.public_id || internalId;
        adminById[internalId] = ad;
        adminById[publicId] = ad;
        var ref = {
          publicId: publicId,
          internalId: internalId,
          address: ad.address || ad.adb || '',
          name: ad.name || ad.display_name || ''
        };
        refMap[internalId] = ref;
        refMap[publicId] = ref;
      });
      var alasByDevice = {};
      alasAssignments.forEach(function (binding) {
        var key = String(binding.device_id || '');
        if (!key || alasByDevice[key]) return;
        alasByDevice[key] = binding;
      });
      state.adminDeviceCache = adminList;
      var list = devices.map(function (d) {
        var merged = Object.assign({}, d, { session: sessions[d.id] || sessions[d.device_id] || null });
        return adaptDevice(merged, adminById, liveViewerMap, alasByDevice);
      });
      var nameMap = {};
      list.forEach(function (adapted) {
        var ref = refMap[adapted.id] || refMap[adapted.device_id];
        if (!adapted.name || !ref || nameMap[adapted.name]) return;
        nameMap[adapted.name] = ref;
      });
      state.deviceNameMap = nameMap;
      state.deviceRefMap = refMap;
      state.publicDevices = list;
      state.publicDevicesStale = false;
      state.publicDevicesStaleAt = 0;
      return list;
  }

  // Keep the last successful result during rate limiting without issuing more requests.
  async function fetchDeviceSnapshot(options = {}) {
    try {
      const snapshot = await apiRequest('/api/workbench/snapshot', { cache: options.cache, force: options.force });
      return applyDeviceSnapshot(snapshot);
    } catch (error) {
      if (![429, 444].includes(httpStatus(error)) && !['EDGE_CHALLENGE', 'WAF_BLOCKED'].includes(error?.code)) throw error;
      state.publicDevicesStale = true;
      state.publicDevicesStaleAt = Date.now();
      return state.publicDevices.slice();
    }
  }

  /* ---------------- 用户 ---------------- */

  function userStatusOf(u) {
    // 先按服务端 expiration_state 判定：到期账户的 is_active 也是 false，
    // 若先看 is_active，已到期会被误标成「已停用」（剩余天数胶囊也会从「已到期」变成「0 天」）。
    if (u.expiration_state === 'disabled') return 'disabled';
    if (u.expiration_state === 'expired') return 'expired';
    if (u.expiration_state === 'expiring') return 'expiring';
    if (u.is_active === false) return 'disabled';
    return 'normal';
  }

  /* ---------------- ALAS ---------------- */

  function settingBoolean(value, fallback) {
    if (value === undefined || value === null) return fallback !== false;
    if (typeof value === 'string') {
      var normalized = value.trim().toLowerCase();
      if (!normalized) return false;
      return ['false', '0', 'off', 'no', 'disabled'].indexOf(normalized) < 0;
    }
    return value !== false && value !== 0;
  }

  // 投屏管理下发的工作台功能开关：只接受布尔值，未知键忽略，
  // 缺失键一律视为启用（后端同样是「缺省即启用」）。
  function workbenchFeatureFlags(raw) {
    if (!raw || typeof raw !== 'object') return {};
    var flags = {};
    Object.keys(raw).forEach(function (key) {
      var value = raw[key];
      if (typeof value === 'boolean') flags[key] = value;
      else if (typeof value === 'string' || typeof value === 'number') flags[key] = settingBoolean(value, true);
    });
    return flags;
  }

  function sameFeatureFlags(a, b) {
    var left = a || {};
    var right = b || {};
    var leftKeys = Object.keys(left);
    var rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (var i = 0; i < leftKeys.length; i += 1) {
      if (left[leftKeys[i]] !== right[leftKeys[i]]) return false;
    }
    return true;
  }

  // 底部菜单编排（一级 / 二级 + 顺序）：只接受字符串数组，未知形状视为未下发。
  function workbenchMenuLayout(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var toList = function (value) {
      if (!Array.isArray(value)) return [];
      return value.map(function (item) { return String(item == null ? '' : item).trim(); })
        .filter(function (item) { return !!item; });
    };
    return { level1: toList(raw.level1), level2: toList(raw.level2) };
  }

  function sameWorkbenchLayout(a, b) {
    if (!a || !b) return a === b;
    return JSON.stringify(a.level1 || []) === JSON.stringify(b.level1 || [])
      && JSON.stringify(a.level2 || []) === JSON.stringify(b.level2 || []);
  }

  function normalizedViewerStopSettings(payload) {
    var source = payload && payload.data && typeof payload.data === 'object' ? payload.data : (payload || {});
    var value = function (key, fallback) {
      return source[key] === undefined || source[key] === null ? fallback : source[key];
    };
    var boolValue = function (raw, fallback) {
      if (raw === true || raw === false) return raw;
      var text = String(raw == null ? '' : raw).trim().toLowerCase();
      if (text === 'true' || text === '1' || text === 'yes' || text === 'on') return true;
      if (text === 'false' || text === '0' || text === 'no' || text === 'off') return false;
      return fallback;
    };
    var minutesValue = function (raw, fallback) {
      var minutes = Number(raw);
      return isFinite(minutes) && Math.floor(minutes) === minutes && minutes >= 5 && minutes <= 10
        ? minutes : fallback;
    };
    var settings = {
      viewer_focus_enabled: boolValue(value('viewer_focus_enabled', false), false),
      viewer_focus_grace_seconds: Number(value('viewer_focus_grace_seconds', 30)),
      viewer_focus_timeout_seconds: Number(value('viewer_focus_timeout_seconds', 300)),
      viewer_focus_reset_seconds: Number(value('viewer_focus_reset_seconds', 10)),
      viewer_idle_minutes: Number(value('viewer_idle_minutes', 0)),
      control_idle_minutes: Number(value('control_idle_minutes', 0)),
      viewer_warning_seconds: Number(value('viewer_warning_seconds', 60)),
      viewer_grid_idle_enabled: boolValue(value('viewer_grid_idle_enabled', true), true),
      viewer_control_renew_enabled: boolValue(value('viewer_control_renew_enabled', true), true),
      viewer_hidden_stop_enabled: boolValue(value('viewer_hidden_stop_enabled', VIEWER_STOP_DEFAULTS.viewer_hidden_stop_enabled), true),
      viewer_hidden_stop_minutes: minutesValue(value('viewer_hidden_stop_minutes', VIEWER_STOP_DEFAULTS.viewer_hidden_stop_minutes), 5),
      viewer_blur_stop_enabled: boolValue(value('viewer_blur_stop_enabled', VIEWER_STOP_DEFAULTS.viewer_blur_stop_enabled), false),
      viewer_blur_stop_minutes: minutesValue(value('viewer_blur_stop_minutes', VIEWER_STOP_DEFAULTS.viewer_blur_stop_minutes), 5),
      viewer_stop_settings_synced: boolValue(value('viewer_stop_settings_synced', VIEWER_STOP_DEFAULTS.viewer_stop_settings_synced), false)
    };
    if (settings.viewer_stop_settings_synced) {
      settings.viewer_blur_stop_enabled = settings.viewer_hidden_stop_enabled;
      settings.viewer_blur_stop_minutes = settings.viewer_hidden_stop_minutes;
    }
    return settings;
  }

  function adoptViewerStopSettings(payload) {
    if (!payload || typeof payload !== 'object') return;
    var source = payload.viewer_hidden_stop_enabled !== undefined
      ? payload
      : (payload.preferences || payload.settings || payload.data || null);
    if (!source || source.viewer_hidden_stop_enabled === undefined) return;
    state.viewerStopSettings = normalizedViewerStopSettings(source);
    if (state.watchActive && window.ViewerPolicy) window.ViewerPolicy.update(state.viewerStopSettings);
  }

  const {browserDeviceId} = Api;

  function handlerDevicesList(opts) {
    var query = (opts && opts.query) || {};
    return fetchDeviceSnapshot(opts).then(function (list) {
      if (query.permission === 'watch') {
        list = list.filter(function (d) { return d.permission !== false; });
      }
      return {
        items: list,
        devices: list,
        sessions: list.filter(function (d) { return d.streaming; }),
        stale: state.publicDevicesStale === true,
        stale_at: state.publicDevicesStaleAt || null
      };
    });
  }

  const dashboardState = window.ScrcpyGateDashboardState;

  // Apply the same instance and account rules to the summary and per-device rows.
  function handlerDashboardOverview(opts) {
    opts = opts || {};
    var query = opts.query || { runtime: '1' };
    return apiRequest('/api/admin/dashboard/snapshot', {
      query: query,
      force: opts.force === true,
      cache: opts.cache
    }).then(function (payload) {
      var sessions = payload.sessions || {};
      var devices = (payload.devices || []).map(function (device) {
        var id = device.id || device.device_id;
        var adapted = adaptDevice(Object.assign({}, device, { session: sessions[id] || device.session || null }), null);
        // The admin snapshot keeps the internal id in `id` and the opaque id in
        // `public_id`; retain both on the adapted row so ALAS bindings can be
        // matched without falling back to a global status.
        adapted.public_id = device.public_id || device.publicId || null;
        adapted.publicId = adapted.public_id;
        return adapted;
      });
      var alas = payload.alas || {};
      var usersByName = {};
      (Array.isArray(payload.users) ? payload.users : []).forEach(function (user) {
        var username = String(user && (user.username || user.user_name) || '').trim();
        if (username) usersByName[username] = user;
      });
      var statusByConfig = Object.create(null);
      var statusItems = Array.isArray(alas.config_statuses) ? alas.config_statuses : [];
      statusItems.forEach(function (item) {
        var config = String(item && (item.config || item.config_name || item.configName) || '').trim();
        if (config) statusByConfig[config] = item;
      });
      var bindingRows = Array.isArray(alas.bindings) && alas.bindings.length ? alas.bindings : alas.assignments;
      var bindings = (Array.isArray(bindingRows) ? bindingRows : []).filter(function (binding) { return !!binding; });
      var bindingByDevice = {};
      var bindingByConfig = {};
      bindings.forEach(function (binding) {
        var config = String(binding.config_name || binding.configName || '').trim();
        if (config && !bindingByConfig[config]) bindingByConfig[config] = binding;
        dashboardState.refs(binding).forEach(function (deviceId) {
          if (!bindingByDevice[deviceId]) bindingByDevice[deviceId] = [];
          if (bindingByDevice[deviceId].indexOf(binding) < 0) bindingByDevice[deviceId].push(binding);
        });
      });
      var configNames = [];
      var addConfig = function (value) {
        var config = typeof value === 'object' ? value && (value.config || value.config_name || value.configName || value.name) : value;
        config = String(config || '').trim();
        if (config && configNames.indexOf(config) < 0) configNames.push(config);
      };
      (Array.isArray(alas.configs) ? alas.configs : []).forEach(addConfig);
      bindings.forEach(function (binding) { addConfig(binding.config_name || binding.configName); });
      statusItems.forEach(function (item) { addConfig(item); });
      var summaryEntries = configNames.map(function (config) {
        var binding = bindingByConfig[config];
        var item = statusByConfig[config];
        var owner = binding && binding.username || item && item.username;
        return dashboardState.entry(item, binding, usersByName[String(owner || '').trim()]);
      });
      var summaryFallback = configNames.length ? null : (alas.status || (alas.configured ? 'unknown' : 'disabled'));
      var summaryState = dashboardState.aggregate(summaryEntries, summaryFallback);
      // A catalog-level failure is an independent service problem. Keep it in
      // the card summary without applying it to unrelated device rows.
      if (alas.catalog_error && summaryState.tone !== 'error') {
        summaryState = summaryEntries.length
          ? { code: 'partial_error', label: '部分异常', tone: 'error', error: true }
          : dashboardState.aggregate([], 'error');
      }
      devices = devices.map(function (device) {
        var deviceBindings = [];
        dashboardState.refs(device).forEach(function (deviceId) {
          (bindingByDevice[deviceId] || []).forEach(function (binding) {
            if (deviceBindings.indexOf(binding) < 0) deviceBindings.push(binding);
          });
        });
        var deviceEntries = deviceBindings.map(function (binding) {
          var config = String(binding.config_name || binding.configName || '').trim();
          var item = statusByConfig[config];
          var owner = binding.username || item && item.username;
          return dashboardState.entry(item, binding, usersByName[String(owner || '').trim()]);
        });
        var deviceState = dashboardState.aggregate(deviceEntries, deviceBindings.length ? null : 'unbound');
        var next = Object.assign({}, device);
        next.alasStatus = deviceState.label;
        next.alasStatusCode = deviceState.code;
        next.alasStatusTone = deviceState.tone;
        next.alasConfig = deviceBindings.length ? (deviceBindings[0].config_name || deviceBindings[0].configName || '') : '';
        next.alasConfigs = deviceBindings.map(function (binding) { return binding.config_name || binding.configName || ''; }).filter(Boolean);
        next.alasBinding = deviceBindings.length > 0;
        return next;
      });
      alas = Object.assign({}, alas, {
        dashboard_status: summaryState.code,
        dashboard_label: summaryState.label,
        dashboard_tone: summaryState.tone
      });
      var loggingHealth = payload.logging_health || payload.loggingHealth || {};
      return {
        items: devices,
        devices: devices,
        sessions: devices.filter(function (device) { return device.streaming; }),
        activeSessions: payload.active_sessions || [],
        users: payload.users || [],
        alas: alas,
        attention: Array.isArray(payload.attention) ? payload.attention : [],
        recent_activities: Array.isArray(payload.recent_activities) ? payload.recent_activities : [],
        updated_at: payload.updated_at || null,
        logging_health: loggingHealth,
        loggingHealth: loggingHealth
      };
    });
  }

  function currentUserIsAdmin() {
    var current = window.ScrcpyGateSession && window.ScrcpyGateSession.current && window.ScrcpyGateSession.current();
    if (current) {
      return current.roleKey === 'admin' || current.role === '管理员' || current.isAdmin === true;
    }
    return state.userRole === 'admin';
  }

  // 普通用户与管理员在工作台上都读取自己的偏好。
  function handlerQualityConfig() {
    return apiGet('/api/video/preferences').then(buildQualityPayload);
  }

  // 管理页读取系统的默认画质。
  function handlerAdminQualityConfig() {
    return apiGet('/api/admin/video').then(buildQualityPayload);
  }

  function parseResMode(body, fallbackMaxSize) {
    var maxSize = fallbackMaxSize;
    var resMode = body.resMode || '';
    if (resMode === 'custom' || body.customChecked) {
      var w = Number(body.customW) || 0;
      var h = Number(body.customH) || 0;
      if (w > 0 || h > 0) maxSize = Math.max(w, h);
    } else {
      var m = String(resMode).match(/(\d+)\s*[x×]\s*(\d+)/i);
      if (m) maxSize = Math.max(Number(m[1]), Number(m[2]));
    }
    if (body.maxRes && !isNaN(Number(body.maxRes))) maxSize = Number(body.maxRes);
    return maxSize;
  }

  function qualityVideoBody(body) {
    body = body || {};
    var maxSize = parseResMode(body, 1280);
    var bitrate = Number(body.bitrate);
    var fps = Number(body.fps);
    var presetId = body.presetId || body.preset_id;
    var videoBody = {
      profile: presetId ? String(presetId) : 'custom',
      max_size: maxSize
    };
    if (!isNaN(bitrate) && bitrate > 0) videoBody.video_bit_rate = Math.round(bitrate * 1000000);
    if (!isNaN(fps) && fps > 0) videoBody.max_fps = Math.round(fps);
    if (body.defaultMode) videoBody.scrcpy_stream_mode = pageModeToServer(body.defaultMode);
    return videoBody;
  }

  function adoptEffectiveQuality(config, effective) {
    if (!config || !effective || typeof effective !== 'object') return config;
    var items = config.presets && Array.isArray(config.presets.items) ? config.presets.items : [];
    var id = String(effective.profile || '');
    var item = items.filter(function (row) { return row && row.id === id; })[0] || null;
    var c = config.config || config.settings || config.params || {};
    var maxSize = Number(effective.max_size) || 1280;
    if (item) {
      c.resMode = String(item.width) + 'x' + String(item.height);
      c.customW = Number(item.width) || maxSize;
      c.customH = Number(item.height) || profileHeight(maxSize);
      c.fps = Number(item.fps) || Number(effective.max_fps) || 30;
      c.bitrate = Number(item.bitrate) || bpsToMbps(effective.video_bit_rate);
      config.selectedPresetId = item.id;
      config.presetId = item.id;
    } else {
      c.resMode = resModeOf(maxSize);
      c.customW = profileWidth(maxSize);
      c.customH = profileHeight(maxSize);
      c.fps = Number(effective.max_fps) || c.fps;
      c.bitrate = bpsToMbps(effective.video_bit_rate) || c.bitrate;
      config.selectedPresetId = '';
      config.presetId = '';
    }
    if (effective.scrcpy_stream_mode) c.defaultMode = streamModeToPage(effective.scrcpy_stream_mode);
    config.config = c;
    config.settings = c;
    config.params = c;
    config.effective = effective;
    return config;
  }

  function handlerMirrorFullscreen(opts) {
    var body = (opts && opts.body) || {};
    var params = (opts && opts.params) || {};
    var deviceId = body.deviceId || body.device_id || params.deviceId || state.deviceId;
    if (!deviceId) return Promise.reject(unsupportedError('请先选择设备'));
    return apiPut('/api/devices/' + encodeURIComponent(deviceId) + '/mirror/settings', {
      fullscreen: body.fullscreen !== false,
      client_id: body.clientId || body.client_id || (state.session && state.session.client_id) || ''
    }).then(function (payload) {
      return requireSuccessful(payload, '全屏画质切换失败') || { ok: true };
    });
  }

  function handlerQualityUpdate(opts) {
    var body = (opts && opts.body) || {};
    var deviceId = body.deviceId || body.device_id || state.deviceId;
    if (!deviceId) return Promise.reject(unsupportedError('请先选择设备'));
    if (!body.presetId) return Promise.reject(unsupportedError('请选择画质预设'));
    var videoBody = { profile: String(body.presetId) };
    if (body.defaultMode) videoBody.scrcpy_stream_mode = pageModeToServer(body.defaultMode);
    videoBody.client_id = body.clientId || body.client_id || (state.session && state.session.client_id) || '';
    return apiPut('/api/devices/' + encodeURIComponent(deviceId) + '/mirror/settings', videoBody)
      .then(function (payload) { return requireSuccessful(payload, '画质应用失败'); })
      .then(function (applied) {
        if (state.deviceId && String(deviceId) !== String(state.deviceId)) return { stale: true };
        return handlerQualityConfig().then(function (config) {
          if (state.deviceId && String(deviceId) !== String(state.deviceId)) return { stale: true };
          adoptEffectiveQuality(config, applied.effective || applied.preferences);
          config.applyResult = applied;
          config.applied = applied;
          config.restarted = !!applied.restarted;
          config.deferred = !!applied.deferred;
          return config;
        });
      });
  }

  function handlerAdminQualityUpdate(opts) {
    var body = (opts && opts.body) || {};
    var adminUpdates = body.presetId === undefined && body.resMode === undefined ? {} : qualityVideoBody(body);
    if (body.presets && typeof body.presets === 'object' && !Array.isArray(body.presets)) {
      adminUpdates.presets = body.presets;
    }
    var uqKeys = ['default_preset', 'default_preset_id', 'video_default_preset', 'enabled_presets', 'bandwidth_preset', 'bandwidth_profile', 'bandwidth_profile_id', 'max_size_limit'];
    uqKeys.forEach(function (k) { if (body[k] !== undefined) adminUpdates[k] = body[k]; });
    ['viewer_focus_enabled', 'viewer_focus_grace_seconds', 'viewer_focus_timeout_seconds', 'viewer_focus_reset_seconds', 'viewer_idle_minutes', 'control_idle_minutes', 'viewer_warning_seconds', 'viewer_grid_idle_enabled', 'viewer_control_renew_enabled', 'viewer_hidden_stop_enabled', 'viewer_hidden_stop_minutes', 'viewer_blur_stop_enabled', 'viewer_blur_stop_minutes', 'viewer_stop_settings_synced'].forEach(function (k) {
      if (body[k] !== undefined) adminUpdates[k] = body[k];
    });
    if (body.viewerHiddenStopEnabled !== undefined) adminUpdates.viewer_hidden_stop_enabled = body.viewerHiddenStopEnabled;
    if (body.viewerHiddenStopMin !== undefined) adminUpdates.viewer_hidden_stop_minutes = Number(body.viewerHiddenStopMin);
    if (body.viewerBlurStopEnabled !== undefined) adminUpdates.viewer_blur_stop_enabled = body.viewerBlurStopEnabled;
    if (body.viewerBlurStopMin !== undefined) adminUpdates.viewer_blur_stop_minutes = Number(body.viewerBlurStopMin);
    if (body.viewerStopSettingsSynced !== undefined) adminUpdates.viewer_stop_settings_synced = body.viewerStopSettingsSynced;
    if (body.fullscreenQuality !== undefined) adminUpdates.fullscreen_profile = body.fullscreenQuality || '';
    if (body.rawV2 !== undefined || body.protoAvail !== undefined || body.legacyAvail !== undefined) {
      var modes = [];
      if (body.rawV2 !== false) modes.push('raw');
      if (body.protoAvail === true) modes.push('protocol');
      if (body.legacyAvail === true) modes.push('legacy');
      adminUpdates.enabled_stream_modes = modes.length ? modes : ['raw'];
    }
    var hasSession = body.sessionLimitH !== undefined && body.sessionLimitH !== '' && !isNaN(Number(body.sessionLimitH));
    if (hasSession) {
      var sessionVal = Number(body.sessionLimitH);
      adminUpdates.max_session_minutes = body.sessionLimitUnit === 'h' ? Math.round(sessionVal * 60) : Math.round(sessionVal);
    }
    return apiPut('/api/admin/video', adminUpdates)
      .then(function (payload) { return requireSuccessful(payload, '画质设置保存失败'); })
      .then(buildQualityPayload);
  }

  function handlerQualityPresets(action, opts) {
    var body = (opts && opts.body) || {};
    var params = (opts && opts.params) || {};
    var id = params.id || params.presetId || '';
    var path = '/api/admin/video/presets' + (action === 'create' ? '' : '/' + encodeURIComponent(id));
    var request;
    if (action === 'delete') {
      request = apiDelete(path);
    } else {
      const save = action === 'create' ? apiPost : apiPut;
      request = save(path, {
        name: body.name, width: Number(body.width), height: Number(body.height),
        fps: Number(body.fps), bitrate: Number(body.bitrate),
        fullscreen_only: body.fullscreen_only === true
      });
    }
    return request.then(function (payload) {
      return requireSuccessful(payload, '画质预设操作失败');
    }).then(buildQualityPayload);
  }

  function handlerQualityStatus() {
    return apiGet('/api/admin/video/status').then(function (payload) {
      var result = Object.assign({}, payload || {});
      if (result.updatedAt !== undefined) result.updatedAt = fmtTs(result.updatedAt);
      return result;
    });
  }

  function handlerQualityClients() {
    return apiGet('/api/admin/video/status').then(function (payload) {
      var clients = (payload.clients || []).map(function (client) {
        return {
          id: client.client_id,
          name: client.username,
          username: client.username,
          device: client.device_name || client.device_id,
          conn: fmtTs(client.connected_at),
          queue: Number(client.queue_size) || 0,
          bytes: Math.round((Number(client.queue_bytes) || 0) / 1024),
          drop: Number(client.drops) || 0,
          role: client.has_control ? 'control' : 'watch'
        };
      });
      return { clients: clients, items: clients };
    });
  }

  function handlerAdminQualityReset(opts) {
    var params = (opts && opts.params) || {};
    var id = params.id || params.presetId || (opts && opts.body && (opts.body.preset_id || opts.body.presetId));
    if (!id) return Promise.reject(unsupportedError('请选择要恢复的内置预设'));
    return apiPost('/api/admin/video/presets/' + encodeURIComponent(id) + '/reset', {})
      .then(function (payload) { return requireSuccessful(payload, '恢复默认设置失败'); })
      .then(buildQualityPayload);
  }

  function handlerAdminQualityRestart() {
    return apiPost('/api/admin/video/restart', {}).then(function (payload) {
      return payload || { ok: true, restarted: [], deferred: [], failed: [] };
    });
  }

  function internalIdFor(publicId) {
    var ref = state.deviceRefMap && state.deviceRefMap[publicId];
    if (ref && ref.internalId) return ref.internalId;
    return publicId;
  }

  // 新建/更新设备后立刻登记 public→internal 映射：否则紧接着的
  // 测试连接 / 编辑 / 删除会把 public id 当成内部 id 发给后端并得到 404。
  function rememberDeviceRef(publicId, device) {
    var internalId = String((device && (device.id || device.device_id)) || publicId || '');
    var resolvedPublic = String(publicId || internalId);
    if (!resolvedPublic || !internalId) return;
    var ref = {
      publicId: resolvedPublic,
      internalId: internalId,
      address: (device && (device.address || device.adb)) || '',
      name: (device && (device.name || device.display_name)) || ''
    };
    if (!state.deviceRefMap) state.deviceRefMap = {};
    state.deviceRefMap[resolvedPublic] = ref;
    state.deviceRefMap[internalId] = ref;
  }

  function handlerDevicesCheck(opts) {
    var params = (opts && opts.params) || {};
    var publicId = params.id;
    var cached = state.deviceRefMap[publicId] || {};
    return apiPost('/api/admin/devices/' + encodeURIComponent(internalIdFor(publicId)) + '/adb/test', {}).then(function (r) {
      var d = r || {};
      var connection = deviceConnection(Object.assign({}, d, {
        adb_state: d.adb_state || d.state || (d.ok === true ? 'online' : 'check-fail')
      }));
      var failed = d.ok === false || !!String(d.last_error || '').trim();
      return {
        device: {
          id: publicId,
          internalId: cached.internalId || internalIdFor(publicId),
          ...connection,
          adb: d.address || cached.address || '',
          codec: d.codec || null,
          latency: d.latency_ms != null ? d.latency_ms : null,
          heartbeat: fmtTs(d.last_checked_at),
          lastError: failed ? (d.last_error || d.error || d.detail || null) : null,
          statusDetail: d.detail || d.diagnostic || '',
          checkOk: !failed
        }
      };
    });
  }

  function handlerDevicesCreate(opts) {
    var body = (opts && opts.body) || {};
    return apiPut('/api/admin/devices', {
      address: body.address || body.adb || '',
      name: body.name || '',
      enabled: body.enabled !== false
    }).then(function (r) {
      var devices = r.devices || [];
      var created = null;
      if (r.device_id) {
        for (var i = 0; i < devices.length; i++) {
          if (devices[i].id === r.device_id || devices[i].device_id === r.device_id) created = devices[i];
        }
      }
      if (!created && devices.length) created = devices[devices.length - 1];
      if (!created) return { ok: true, device: { id: r.public_device_id || r.device_id } };
      var adminById = {};
      devices.forEach(function (device) {
        adminById[device.id] = device;
        if (device.public_id) adminById[device.public_id] = device;
      });
      var publicId = created.public_id || created.id;
      rememberDeviceRef(publicId, created);
      return { ok: true, device: adaptDevice(Object.assign({}, created, { id: publicId, device_id: publicId }), adminById) };
    });
  }

  function handlerDevicesUpdate(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var publicId = params.id;
    // 只下发调用方真正给出的字段：这里以前无条件带 address:'' ，
    // 于是「停用/启用设备」这种单字段请求会因为 address_required 被服务端拒绝。
    var req = { device_id: internalIdFor(publicId) };
    var address = body.address || body.adb;
    if (address) req.address = address;
    if (body.name !== undefined) req.name = body.name;
    if (body.enabled !== undefined) req.enabled = !!body.enabled;
    return apiPut('/api/admin/devices', req).then(function (r) {
      var devices = r.devices || [];
      var updated = null;
      for (var i = 0; i < devices.length; i++) {
        if (devices[i].id === internalIdFor(publicId)) updated = devices[i];
      }
      if (!updated) return { ok: true, device: { id: publicId } };
      var adminById = {};
      devices.forEach(function (device) {
        adminById[device.id] = device;
        if (device.public_id) adminById[device.public_id] = device;
      });
      var resolvedPublicId = updated.public_id || publicId;
      rememberDeviceRef(resolvedPublicId, updated);
      return { ok: true, device: adaptDevice(Object.assign({}, updated, { id: resolvedPublicId, device_id: resolvedPublicId }), adminById) };
    });
  }

  function handlerDevicesDelete(opts) {
    var params = (opts && opts.params) || {};
    return apiDelete('/api/admin/devices/' + encodeURIComponent(internalIdFor(params.id))).then(function (r) {
      return r || { ok: true };
    });
  }

  /* 工作台通知中心：读当前用户的收件箱（/api/notifications），
     服务端只存 kind + data，文案在这里按语言生成。 */
  var NOTIFICATION_TITLES = {
    account_expiring: ['账户即将到期', 'Account expiring soon'],
    account_expired: ['账户已到期', 'Account expired'],
    alas_guard_failed: ['ALAS 实例恢复失败', 'ALAS instance recovery failed'],
    login_environment_changed: ['登录环境发生变化', 'Sign-in environment changed'],
    account_updated: ['账户信息已更新', 'Account updated'],
    permission_changed: ['权限已变更', 'Permissions changed'],
    session_disconnected: ['投屏会话已断开', 'Casting session ended'],
    device_unavailable: ['设备已不可用', 'Device unavailable']
  };
  var NOTIFICATION_SEVERITY_TONE = {
    error: 'error',
    warning: 'warn',
    warn: 'warn',
    success: 'success',
    info: 'info'
  };
  var ACCOUNT_FIELD_LABELS = {
    created: ['新建', 'created'],
    enabled: ['启用状态', 'enabled'],
    role: ['角色', 'role'],
    expires_at: ['到期时间', 'expiry'],
    password: ['密码', 'password']
  };

  function notificationDate(epochSeconds) {
    var numeric = Number(epochSeconds);
    if (!isFinite(numeric) || numeric <= 0) return '';
    var date = new Date(numeric * 1000);
    if (isNaN(date.getTime())) return '';
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  function notificationMessage(kind, data) {
    data = data || {};
    var en = window.ScrcpyGateDashboard.isEnglish();
    var days = Number(data.days);
    var expires = notificationDate(data.expires_at);
    var device = String(data.device || '').trim();
    var actor = String(data.actor || '').trim();
    if (kind === 'alas_guard_failed') {
      var config = String(data.config || '').trim();
      return (en ? 'Could not recover ALAS instance' : '无法恢复 ALAS 实例') + (config ? ' ' + config : '');
    }
    if (kind === 'account_expiring') {
      if (en) {
        return (expires ? 'Expires on ' + expires : 'Expiring soon')
          + (isFinite(days) && days > 0 ? ' · ' + days + ' days left' : '')
          + ' — ask an administrator to renew';
      }
      return (expires ? '将于 ' + expires + ' 到期' : '即将到期')
        + (isFinite(days) && days > 0 ? '，还剩 ' + days + ' 天' : '')
        + '，请联系管理员续期';
    }
    if (kind === 'account_expired') {
      if (en) {
        return (expires ? 'Expired on ' + expires : 'Expired') + ' — device and ALAS access has stopped';
      }
      return (expires ? '已于 ' + expires + ' 到期' : '已到期') + '，设备投屏与 ALAS 权限已失效';
    }
    if (kind === 'login_environment_changed') {
      var change = data.device ? (en ? 'Different browser' : '浏览器标识发生变化') : (en ? 'Different IP address' : '登录 IP 发生变化');
      return change + (en ? '. If unexpected, change your password and sign out other devices.' : '。如非本人操作，请修改密码并退出其他设备。');
    }
    if (kind === 'account_updated') {
      var changed = (data.changed || []).map(function (key) {
        var labels = ACCOUNT_FIELD_LABELS[key];
        return labels ? labels[en ? 1 : 0] : String(key || '');
      }).filter(Boolean);
      var list = changed.join(en ? ', ' : '、');
      if (en) {
        return 'An administrator' + (actor ? ' ' + actor : '') + ' updated your account'
          + (list ? ' (' + list + ')' : '');
      }
      return '管理员' + (actor ? ' ' + actor + ' ' : '') + '更新了你的账户' + (list ? '（' + list + '）' : '');
    }
    if (kind === 'permission_changed') {
      var scope = String(data.scope || '').toLowerCase();
      var detail = String(data.detail || '').trim();
      if (en) {
        var what = scope === 'alas' ? 'ALAS config' : (scope === 'device' ? 'Device' : 'Permission');
        return what + ' access ' + (data.revoked ? 'was revoked' : 'was updated')
          + (detail ? ': ' + detail : '')
          + (actor ? ' (by ' + actor + ')' : '');
      }
      var label = scope === 'alas' ? 'ALAS 配置' : (scope === 'device' ? '设备' : '权限');
      return label + '权限' + (data.revoked ? '已被收回' : '已更新')
        + (detail ? '：' + detail : '')
        + (actor ? '（管理员 ' + actor + '）' : '');
    }
    if (kind === 'session_disconnected') {
      if (en) {
        return 'An administrator' + (actor ? ' ' + actor : '') + ' ended '
          + (device ? 'the "' + device + '"' : 'your') + ' casting session';
      }
      return '管理员' + (actor ? ' ' + actor + ' ' : '') + '结束了'
        + (device ? '「' + device + '」' : '你的') + '投屏会话';
    }
    if (kind === 'device_unavailable') {
      if (en) return (device ? 'Device "' + device + '"' : 'A device you used') + ' was disabled or removed';
      return (device ? '设备「' + device + '」' : '你使用的设备') + '已被停用或删除';
    }
    return '';
  }

  function adaptNotification(item) {
    var raw = item && typeof item === 'object' ? item : {};
    var kind = String(raw.kind || '').trim();
    var data = raw.data && typeof raw.data === 'object' ? raw.data : {};
    var titlePair = NOTIFICATION_TITLES[kind] || ['通知', 'Notice'];
    var title = titlePair[window.ScrcpyGateDashboard.isEnglish() ? 1 : 0];
    var message = notificationMessage(kind, data);
    var severity = String(raw.severity || 'info').toLowerCase();
    return {
      id: String(raw.id == null ? '' : raw.id),
      kind: kind,
      title: title,
      message: message,
      href: String(raw.href || ''),
      severity: severity,
      result: severity === 'error' ? 'failure' : (severity === 'warning' ? 'denied' : 'success'),
      type: NOTIFICATION_SEVERITY_TONE[severity] || 'info',
      createdAt: Number(raw.created_at) || 0,
      time: Number(raw.created_at) || 0,
      read: raw.read === true
    };
  }

  function handlerNotificationsList(opts) {
    var query = (opts && opts.query) || {};
    var serverQuery = {};
    var limit = Number(query.limit);
    if (isFinite(limit) && limit > 0) serverQuery.limit = Math.min(100, Math.round(limit));
    return apiGet('/api/notifications', serverQuery).then(function (payload) {
      payload = payload && typeof payload === 'object' ? payload : {};
      var source = Array.isArray(payload.items) ? payload.items : [];
      var items = source.map(adaptNotification).filter(function (item) { return !!item.id; });
      return {
        items: items,
        notifications: items,
        total: Number(payload.total != null ? payload.total : items.length),
        unread: Number(payload.unread != null ? payload.unread : items.filter(function (item) { return !item.read; }).length)
      };
    });
  }

  function handlerNotificationsMarkRead(opts) {
    var body = (opts && opts.body) || {};
    var request = {};
    if (body.all === true || body.mark_all === true) request.all = true;
    else if (Array.isArray(body.ids)) request.ids = body.ids.map(Number).filter(function (value) { return isFinite(value); });
    if (!request.all && !(request.ids && request.ids.length)) {
      return Promise.resolve({ ok: true, marked: 0 });
    }
    return apiPost('/api/notifications/read', request).then(function (payload) {
      var result = payload && typeof payload === 'object' ? payload : {};
      return { ok: true, marked: Number(result.marked) || 0, unread: Number(result.unread) || 0 };
    });
  }

  /* 账户到期提醒只读写 /api/admin/settings 的对应字段。 */
  function accountPolicyPayload(payload) {
    var settings = (payload && payload.settings) || payload || {};
    return {
      expiryReminderDays: settings.expiryReminderDays == null ? 3 : Number(settings.expiryReminderDays)
    };
  }

  function handlerAccountPolicy() {
    return apiGet('/api/admin/settings').then(function (payload) { return accountPolicyPayload(payload); });
  }

  function handlerAccountPolicyUpdate(opts) {
    var body = (opts && opts.body) || {};
    var request = {};
    if (body.expiryReminderDays !== undefined) request.expiryReminderDays = Number(body.expiryReminderDays);
    if (!Object.keys(request).length) return Promise.reject(unsupportedError('没有需要保存的账户策略'));
    return apiPut('/api/admin/settings', request).then(function (payload) { return accountPolicyPayload(payload); });
  }

  function handlerAccountPassword(opts) {
    var body = (opts && opts.body) || {};
    return apiPut('/api/account/password', {
      current_password: body.current,
      new_password: body.password || body.new_password,
      confirm_password: body.confirm
    });
  }

  function unsupportedError(detail) {
    var err = new Error(detail || '该功能暂未支持');
    err.code = 'HTTP_ERROR';
    err.name = 'ScrcpyGateApiError';
    err.detail = { status: 501, payload: { detail: detail || '该功能暂未支持' } };
    return err;
  }

  const media = window.ScrcpyGateMirrorTransport?.({
    Api, state, apiPost, apiRequest, requireSuccessful, unsupportedError, httpStatus, wsBase,
    currentUserIsAdmin, adaptQuality, adoptViewerStopSettings, currentLatencyTuning,
    PROFILE_LATENCY_TUNING, profileWidth, profileHeight, targetVideoMbps
  });
  const shared = { state, apiGet, apiPost, apiPut, apiRequest, requireSuccessful, settingBoolean, userStatusOf, dateStr, deviceConnection };
  Api.register({
    ...media?.handlers,
    ...window.ScrcpyGateUsersApi?.({ ...shared, calendarDaysUntil, expiryEpoch }),
    ...window.ScrcpyGateAlasApi?.({ ...shared, dashboardAlasEntry:dashboardState.entry, fmtTs, unsupportedError }),
    'account.password': handlerAccountPassword,
    'account.policy': handlerAccountPolicy,
    'account.policy.update': handlerAccountPolicyUpdate,
    'dashboard.overview': handlerDashboardOverview,
    'devices.list': handlerDevicesList,
    'quality.config': handlerQualityConfig,
    'quality.update': handlerQualityUpdate,
    'mirror.fullscreen': handlerMirrorFullscreen,
    'quality.admin.config': handlerAdminQualityConfig,
    'quality.admin.update': handlerAdminQualityUpdate,
    'quality.status': handlerQualityStatus,
    'quality.clients': handlerQualityClients,
    'quality.reset': handlerAdminQualityReset,
    'quality.restart': handlerAdminQualityRestart,
    'quality.presets.create': function (opts) { return handlerQualityPresets('create', opts); },
    'quality.presets.update': function (opts) { return handlerQualityPresets('update', opts); },
    'quality.presets.delete': function (opts) { return handlerQualityPresets('delete', opts); },
    'devices.check': handlerDevicesCheck,
    'devices.create': handlerDevicesCreate,
    'devices.update': handlerDevicesUpdate,
    'devices.delete': handlerDevicesDelete,
    'notifications.list': handlerNotificationsList,
    'notifications.markRead': handlerNotificationsMarkRead
  });

  window.ScrcpyGateV2 = {
    ...media?.publicApi,
    state: state,
    resolutionCapLabel: profileLabel,
    // 本浏览器的稳定设备标识（同一台设备进出记录/登录会话都用它）。
    browserDeviceId: browserDeviceId,
    getWorkbenchAlasVisible: function () { return state.workbenchAlasVisible !== false; },
    getWorkbenchFeatures: function () { return state.workbenchFeatures || null; },
    getWorkbenchLayout: function () { return state.workbenchLayout || null; },
  };
})(window, document);

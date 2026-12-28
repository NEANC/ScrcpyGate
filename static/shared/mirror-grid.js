/* 管理员「宫格」视图：一次显示全部设备，按需为每台设备建立观看流。
 *
 * 设计要点：
 * - 每个格子独立一条 `/ws/devices/{id}/video` 连接 + 独立 JMuxer/MSE 播放器，
 *   与单画面适配器（v2-adapter.js）互不干扰；进入宫格前页面会先结束单画面观看。
 * - 宫格固定 12 个坑位（slotCount）：有设备的坑位是设备卡片，没有设备的坑位是
 *   「空坑位」占位卡（点击即去添加 ADB 设备），因此每行形状稳定、不再随设备数量跳动。
 * - 默认全部格子是占位卡片，只有点击「开始截图」才真正起流，并受 maxLive 限制。
 * - 观看端只是接入已有会话（`mirror/start` 返回 viewer_token），不会抢占控制权。
 */
(function (global) {
  'use strict';

  var RawV2 = global.ScrcpyGateRawV2 || null;
  var DEFAULT_MAX_LIVE = 12;
  /* 宫格坑位数量：与页面工具栏「同时显示 12 路」一致，缺设备的坑位显示空坑位。 */
  var DEFAULT_SLOT_COUNT = 12;
  var RECONNECT_DELAYS = [1500, 3000, 6000];
  var RECONNECT_STABLE_MS = 5000;
  /* 统一竖屏的格子比例（9:16）。300px 宽格子 → 屏幕区 290×515。 */
  var UNIFORM_PORTRAIT_ASPECT = 9 / 16;
  /* 与设备卡写入 `--mg-stage-aspect` 时相同的取整方式，避免空坑位与设备卡差 1px。 */
  var PORTRAIT_ASPECT_CSS = Math.round(UNIFORM_PORTRAIT_ASPECT * 1000) / 1000;
  /* 画面旋转后与格子比例相差不超过这个相对值时按等比缩放显示（正好铺满，无边）；
     差得更多（例如 18:9 设备放进 9:16 格子）则改为铺满裁切，同样不出现黑边。 */
  var STAGE_CONTAIN_TOLERANCE = 0.02;

  function create(options) {
    options = options || {};
    var tr = options.tr || function (value) { return String(value == null ? '' : value); };
    const escHtml = window.ScrcpyGateUi.escapeHtml;
    var refreshIcons = options.refreshIcons || function () {};
    var onOpenDevice = options.onOpenDevice || function () {};
    var onAddDevice = options.onAddDevice || function () {};
    var onNotice = options.onNotice || function () {};
    // 卡片实际宽度变化时回调（页面用它提示「滑块受可用宽度限制」）。
    var onTileWidth = options.onTileWidth || null;
    var maxLive = Number(options.maxLive) > 0 ? Math.floor(Number(options.maxLive)) : DEFAULT_MAX_LIVE;
    var slotCount = Number(options.slotCount) > 0 ? Math.floor(Number(options.slotCount)) : DEFAULT_SLOT_COUNT;
    var thumbnailFps = 1;
    /* 画面方向：'portrait' 所有格子统一 9:16 竖框（默认，监控墙一行一个形状、便于扫一眼），
       'device' 跟随每台设备（竖屏设备=竖格，横屏设备=横格）。 */
    var orientation = options.orientation === 'device' ? 'device' : 'portrait';

    var host = null;
    var active = false;
    var tiles = Object.create(null);
    var order = [];
    var slots = [];
    var controls = null;
    var alasTimer = null;
    var alasBusy = false;
    var alasPromise = null;
    var refreshPromise = null;
    var alasLastAttempt = 0;
    var alasGeneration = 0;
    var alasVisible = true;
    var alasEnabled = false;
    var lastTileWidth = 0;          // 最近一次实际生效的卡片宽度
    var lastTileRequestedWidth = 0; // 滑块请求的宽度
    var batchToken = 0;             // 批量操作令牌（一键全部投屏/停止/刷新）

    function refreshAlas(force) {
      var list = document.getElementById('mg-alas-list');
      var summary = document.getElementById('mg-alas-summary');
      if (!list || !summary || !active || !alasVisible || !alasEnabled || document.hidden) return Promise.resolve(true);
      if (alasBusy) return alasPromise || Promise.resolve(true);
      if (force !== true && Date.now() - alasLastAttempt < 5000) return Promise.resolve(true);
      alasLastAttempt = Date.now();
      alasBusy = true;
      var generation = alasGeneration;
      summary.textContent = tr('检查中');
      summary.classList.toggle('is-visually-hidden', !!list.children.length);
      alasPromise = global.ScrcpyGateApi.configured('alas.grid.status', { cache: false, runtime: force === true }).then(function (payload) {
        if (generation !== alasGeneration || !active) return;
        var data = payload || {};
        var items = Array.isArray(data.config_statuses) ? data.config_statuses : [];
        var labels = { running: '运行中', stopped: '已停止', idle: '空闲', waiting: '等待中',
          error: '异常', disconnected: '连接中断', disabled: '已禁用', unknown: '未检查', starting: '启动中', stopping: '停止中' };
        list.innerHTML = items.map(function (item) {
          var state = Object.prototype.hasOwnProperty.call(labels, item.status) ? item.status : 'unknown';
          var checked = Number(item.checked_at);
          var checkedText = checked > 0 ? new Date(checked * 1000).toLocaleTimeString() : '—';
          var stale = state !== 'disabled' && state !== 'unknown' && (!(checked > 0) || Date.now() / 1000 - checked > 90);
          var failed = !stale && state !== 'disabled' && (item.ok === false || !!item.error || state === 'error');
          var tone = failed ? 'error' : stale ? 'pending' : state === 'running' ? 'running' : (state === 'unknown' || state === 'waiting' || state === 'starting' || state === 'stopping') ? 'pending' : 'muted';
          var statusLabel = tr(failed ? state === 'error' ? labels.error : '检查失败' : stale || state === 'unknown' ? '未知' : labels[state]);
          var name = String(item.config || '—');
          var task = !failed && !stale && ['running', 'starting', 'stopping', 'waiting'].indexOf(state) !== -1 ? String(item.task || '') : '';
          var description = name + ' · ' + statusLabel + (task ? ' · ' + task : '') + ' · ' + tr('最近检查') + ' ' + checkedText + (item.error && !stale ? ' · ' + String(item.error) : '');
          return '<div class="mg-alas-item" role="listitem" tabindex="0" data-tone="' + tone + '" title="' + escHtml(description) + '" aria-label="' + escHtml(description) + '">' +
            '<strong><span class="mg-alas-name">' + escHtml(name) + '</span><span class="mg-alas-state"> · ' + escHtml(statusLabel) + '</span></strong>' +
            '<span class="mg-alas-task">' + escHtml(task || tr('无任务')) + '</span><span class="mg-alas-time">' + escHtml(tr('最近检查') + ' ' + checkedText) + '</span></div>';
        }).join('');
        var running = items.filter(function (item) { return item.status === 'running' && item.ok !== false && !item.error && Number(item.checked_at) > Date.now() / 1000 - 90; }).length;
        var hasError = data.error || items.some(function (item) { return item.ok === false || !!item.error; });
        summary.textContent = data.status === 'disabled' ? tr('ALAS 已禁用') : hasError ? tr('部分状态不可用，请重试') : items.length ? noticeText('{0} 个配置 · {1} 个运行中', [items.length, running]) : tr('暂无 ALAS 配置');
        summary.classList.toggle('is-visually-hidden', items.length > 0 && !hasError);
        return !hasError;
      }).catch(function () {
        if (generation !== alasGeneration || !active) return;
        list.textContent = '';
        summary.classList.remove('is-visually-hidden');
        summary.textContent = tr('状态获取失败，请重试');
        return false;
      }).finally(function () {
        if (generation !== alasGeneration) return;
        alasBusy = false;
      });
      return alasPromise;
    }
    function updateAlasPolling(live) {
      if (alasTimer) global.clearInterval(alasTimer);
      alasTimer = null;
      var panel = document.getElementById('mg-alas');
      if (panel) panel.hidden = !alasVisible || !alasEnabled;
      if (!active || !alasVisible || !alasEnabled || document.hidden) return;
      refreshAlas(live === true);
      alasTimer = global.setInterval(refreshAlas, 30000);
    }
    function onAlasVisibility(event) {
      alasVisible = !event.detail || event.detail.visible !== false;
      alasGeneration += 1;
      alasBusy = false;
      updateAlasPolling(true);
    }
    function onAlasAvailability(event) {
      alasEnabled = !!(event.detail && event.detail.enabled);
      alasGeneration += 1;
      alasBusy = false;
      updateAlasPolling(true);
    }

    /* ---------------- 基础工具 ---------------- */

    function apiCall(name, body) {
      var api = global.ScrcpyGateApi;
      if (!api || typeof api.configured !== 'function') return Promise.reject(new Error('api unavailable'));
      return api.configured(name, { body: body || {} });
    }
    function wsBase() {
      var location = global.location || {};
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + (location.host || '');
    }
    function liveCount() {
      return order.filter(function (id) {
        var tile = tiles[id];
        return !!tile && (tile.state === 'starting' || tile.state === 'connecting' || tile.state === 'playing');
      }).length;
    }
    function isLive(tile) {
      return !!tile && (tile.state === 'starting' || tile.state === 'connecting' || tile.state === 'playing');
    }
    function tileList() {
      return order.map(function (id) { return tiles[id]; }).filter(function (tile) { return !!tile; });
    }
    function startableTiles() {
      return tileList().filter(function (tile) {
        return !isLive(tile) && tile.device && tile.device.online === true && tile.device.permission !== false;
      });
    }
    function restartableTiles() {
      return tileList().filter(function (tile) { return isLive(tile) || tile.state === 'error'; });
    }
    function syncToolbar() {
      if (!controls) return;
      var live = liveCount();
      if (controls.startAll) controls.startAll.disabled = !active || live >= maxLive || !startableTiles().length;
      if (controls.stopAll) controls.stopAll.disabled = !active || (live === 0 && !refreshPromise);
      if (controls.refreshAll) controls.refreshAll.disabled = !active || !restartableTiles().length;
    }
    function noticeText(template, values) {
      var text = tr(template);
      return String(text).replace(/\{(\d+)\}/g, function (match, index) {
        var value = values[Number(index)];
        return value === undefined || value === null ? match : String(value);
      });
    }
    function statusText(device) {
      if (!device) return '—';
      if (device.online !== true && device.connectionLabel) return tr(device.connectionLabel);
      if (device.online === false) return tr('离线');
      if (device.online == null) return tr('未检查');
      var parts = [tr('在线')];
      if (Number(device.viewers) > 0) parts.push(Number(device.viewers) + tr(' 人观看'));
      if (device.controller) parts.push(tr('控制：') + String(device.controller));
      return parts.join(' · ');
    }

    /* ---------------- 渲染 ---------------- */

    function tileMarkup(device) {
      var name = escHtml(device.name || device.id);
      var offline = device.online === false;
      var noPermission = device.permission === false;
      var startLabel = escHtml(tr('开始截图'));
      var stopLabel = escHtml(tr('停止截图'));
      var openLabel = escHtml(tr('打开'));
      var controlLabel = escHtml(tr('控制'));
      return '' +
        '<article class="mg-tile" data-device-id="' + escHtml(device.id) + '" data-state="idle">' +
          '<header class="mg-head">' +
            '<span class="mg-dot ' + (offline ? 'off' : (device.online === true ? 'on' : 'unknown')) + '" aria-hidden="true"></span>' +
            '<span class="mg-name" title="' + name + '">' + name + '</span>' +
            '<span class="mg-meta"></span>' +
          '</header>' +
          '<div class="mg-stage" role="button" tabindex="0" aria-label="' + escHtml(noticeText('打开设备 {0} 的单视图', [device.name || device.id])) + '">' +
            '<video class="mg-video" muted playsinline></video>' +
            '<div class="mg-placeholder"><i data-lucide="monitor-off" aria-hidden="true"></i><span class="mg-placeholder-text"></span></div>' +
            '<div class="mg-overlay" hidden><span class="mg-spinner" aria-hidden="true"></span><span class="mg-overlay-text"></span></div>' +
          '</div>' +
          '<footer class="mg-actions">' +
            '<span class="mg-actions-main">' +
              '<button class="mg-btn mg-btn-primary" type="button" data-action="start" title="' + startLabel + '" aria-label="' + startLabel + '"' + (device.online !== true || noPermission ? ' disabled' : '') + '><i data-lucide="play" aria-hidden="true"></i><span class="mg-btn-text">' + startLabel + '</span></button>' +
              '<button class="mg-btn mg-btn-stop" type="button" data-action="stop" title="' + stopLabel + '" aria-label="' + stopLabel + '" hidden><i data-lucide="square" aria-hidden="true"></i><span class="mg-btn-text">' + stopLabel + '</span></button>' +
            '</span>' +
            '<span class="mg-actions-end">' +
              '<button class="mg-btn" type="button" data-action="open" title="' + openLabel + '" aria-label="' + openLabel + '"><i data-lucide="monitor-up" aria-hidden="true"></i><span class="mg-btn-text">' + openLabel + '</span></button>' +
              '<button class="mg-btn" type="button" data-action="control" title="' + controlLabel + '" aria-label="' + controlLabel + '" hidden><i data-lucide="mouse-pointer-click" aria-hidden="true"></i><span class="mg-btn-text">' + controlLabel + '</span></button>' +
            '</span>' +
          '</footer>' +
        '</article>';
    }

    /* 空坑位：没有设备的坑位也要占住格子形状（布局稳定、行数不随设备数量跳动）。
       结构与设备卡一致（头 + 屏幕区 + 底部操作条），所以两种卡总高度相同、同一行齐平；
       整张卡可点击，点击即去「添加 ADB 设备」。 */
    function slotMarkup() {
      var label = escHtml(tr('空坑位'));
      var emptyText = escHtml(tr('未添加设备'));
      var addLabel = escHtml(tr('添加 ADB 设备'));
      return '' +
        '<article class="mg-tile mg-slot" data-state="empty" role="button" tabindex="0" aria-label="' + addLabel + '">' +
          '<header class="mg-head">' +
            '<span class="mg-dot unknown" aria-hidden="true"></span>' +
            '<span class="mg-name">' + label + '</span>' +
            '<span class="mg-meta">' + emptyText + '</span>' +
          '</header>' +
          '<div class="mg-stage">' +
            '<div class="mg-placeholder"><i data-lucide="plus" aria-hidden="true"></i><span class="mg-placeholder-text">' + emptyText + '</span></div>' +
          '</div>' +
          '<footer class="mg-actions">' +
            '<span class="mg-actions-main">' +
              '<span class="mg-btn mg-btn-primary mg-slot-add" aria-hidden="true"><i data-lucide="plus" aria-hidden="true"></i><span class="mg-btn-text">' + addLabel + '</span></span>' +
            '</span>' +
          '</footer>' +
        '</article>';
    }

    function ensureSlot(index) {
      if (slots[index]) return slots[index];
      if (!host) return null;
      var wrapper = document.createElement('div');
      wrapper.innerHTML = slotMarkup();
      var element = wrapper.firstChild;
      var slot = { element: element };
      // 整卡是唯一交互目标，避免嵌套按钮造成重复键盘焦点。
      element.addEventListener('click', function () { onAddDevice(); });
      element.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onAddDevice();
      });
      slots[index] = slot;
      return slot;
    }

    /* 坑位数量固定为 slotCount：设备更少时补空坑位，设备更多时用真实卡片顶掉空坑位。 */
    function syncSlots(deviceCount) {
      if (!host) return;
      var wanted = Math.max(0, slotCount - deviceCount);
      for (var index = 0; index < slotCount; index += 1) {
        var slot = ensureSlot(index);
        if (!slot) continue;
        slot.used = index < wanted;
        if (slot.used && !slot.element.parentNode) host.appendChild(slot.element);
        if (!slot.used && slot.element.parentNode) slot.element.parentNode.removeChild(slot.element);
        if (slot.used) {
          slot.element.style.setProperty('--mg-stage-aspect', String(PORTRAIT_ASPECT_CSS));
          applyElementWidth(slot.element);
        }
      }
      for (var extra = slotCount; extra < slots.length; extra += 1) {
        var stale = slots[extra];
        if (stale && stale.element && stale.element.parentNode) stale.element.parentNode.removeChild(stale.element);
      }
    }

    function ensureTile(device) {
      var tile = tiles[device.id];
      if (tile) return tile;
      if (!host) return null;
      var wrapper = document.createElement('div');
      wrapper.innerHTML = tileMarkup(device);
      var element = wrapper.firstChild;
      host.appendChild(element);
      tile = {
        deviceId: device.id,
        device: device,
        element: element,
        video: element.querySelector('.mg-video'),
        meta: element.querySelector('.mg-meta'),
        placeholder: element.querySelector('.mg-placeholder'),
        placeholderText: element.querySelector('.mg-placeholder-text'),
        overlay: element.querySelector('.mg-overlay'),
        overlayText: element.querySelector('.mg-overlay-text'),
        buttons: {
          start: element.querySelector('[data-action="start"]'),
          stop: element.querySelector('[data-action="stop"]'),
          open: element.querySelector('[data-action="open"]'),
          control: element.querySelector('[data-action="control"]')
        },
        state: 'idle',
        error: '',
        ws: null,
        jmuxer: null,
        viewerToken: '',
        clientId: '',
        transport: '',
        sequence: 0,
        sequenceSeen: false,
        lastFedSequence: 0,
        lastFedSequenceSeen: false,
        awaitingKeyframe: false,
        keyframeRequestAt: 0,
        sourceAspect: 0,
        configGeneration: 0,
        configGenerationSeen: false,
        keyframeSeen: false,
        retryIndex: 0,
        retryTimer: null,
        firstFrameAt: null
      };
      tile.buttons.start.addEventListener('click', function () { startTile(tile); });
      tile.buttons.stop.addEventListener('click', function () { stopTile(tile); });
      tile.buttons.open.addEventListener('click', function () { onOpenDevice(tile.deviceId, { control: false }); });
      tile.buttons.control.addEventListener('click', function () { onOpenDevice(tile.deviceId, { control: true }); });
      var stage = element.querySelector('.mg-stage');
      stage.addEventListener('click', function () { onOpenDevice(tile.deviceId, { control: false }); });
      stage.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (!event.repeat) onOpenDevice(tile.deviceId, { control: false });
      });
      tiles[device.id] = tile;
      // 屏幕区按真实画面比例自适应：竖屏手机不再被塞进 16:9 的黑框里。
      tile.video.addEventListener('loadedmetadata', function () { syncStageAspect(tile, true); });
      tile.video.addEventListener('loadeddata', function () {
        if (tile.ws && tile.jmuxer && tile.video.readyState >= 2) tile.firstFrameAt = performance.now();
      });
      tile.video.addEventListener('resize', function () { syncStageAspect(tile, true); });
      syncTileWidth(tile);
      applyStageAspect(tile);
      return tile;
    }

    function syncStageAspect(tile, decoded) {
      var video = tile && tile.video;
      if (decoded && video.videoWidth > 0 && video.videoHeight > 0) {
        tile.packetWidth = video.videoWidth;
        tile.packetHeight = video.videoHeight;
      }
      var width = tile.packetWidth || Number(video && video.videoWidth) || 0;
      var height = tile.packetHeight || Number(video && video.videoHeight) || 0;
      if (!width || !height || !tile.element) return;
      var ratio = width / height;
      if (!isFinite(ratio) || ratio <= 0) return;
      // 记住画面本身的宽高比，「统一横屏」切换回来时不必等下一帧元数据。
      tile.sourceAspect = Math.max(0.5, Math.min(2.2, ratio));
      applyStageAspect(tile);
      if (tile.transitionFrame) {
        var landscape = width >= height;
        var turn = tile.transitionFrame.landscape !== landscape ? (landscape ? -90 : 90) : 0;
        tile.transitionFrame.moveTo(video, turn);
      }
    }

    /* 按当前方向模式写入格子比例：统一竖屏固定 9:16，跟随设备时用画面比例。
       同时写入倒数（1/比例）供旋转后的画面算宽度 —— CSS 里只用乘法，
       不用 `calc(100% / var(...))`（实测该写法在 Chrome 里不生效）。 */
    function applyStageAspect(tile) {
      if (!tile || !tile.element) return;
      var aspect = stageAspectFor(tile);
      tile.element.style.setProperty('--mg-stage-aspect', String(Math.round(aspect * 1000) / 1000));
      tile.element.style.setProperty('--mg-stage-aspect-inverse', String(Math.round((1 / aspect) * 1000) / 1000));
      applyStageRotation(tile, aspect);
      syncTileWidth(tile);
    }

    /* 画面方向与格子方向不一致时（横屏设备放进统一竖屏的格子）把画面旋转 90°，
       旋转后与格子比例仍然不合的改为铺满裁切 —— 两种情况都不留黑边。 */
    function applyStageRotation(tile, frameAspect) {
      if (!tile || !tile.element || !isFinite(frameAspect) || frameAspect <= 0) return;
      var source = Number(tile.sourceAspect) || 0;
      if (!isFinite(source) || source <= 0) {
        tile.element.classList.remove('is-rotated');
        tile.element.setAttribute('data-fit', 'contain');
        return;
      }
      var rotated = (source > 1) !== (frameAspect > 1);
      var effective = rotated ? 1 / source : source;
      var mismatch = Math.abs(effective - frameAspect) / frameAspect;
      tile.element.classList.toggle('is-rotated', rotated);
      tile.element.setAttribute('data-fit', mismatch <= STAGE_CONTAIN_TOLERANCE ? 'contain' : 'cover');
    }

    function stageAspectFor(tile) {
      if (orientation === 'device') {
        var ratio = Number(tile && tile.sourceAspect) || 0;
        return isFinite(ratio) && ratio > 0 ? ratio : UNIFORM_PORTRAIT_ASPECT;
      }
      return UNIFORM_PORTRAIT_ASPECT;
    }

    function applyStageAspects() {
      tileList().forEach(applyStageAspect);
    }

    // Width follows the slider and the available inline space. Never derive
    // it from the grid's content height: that creates a shrinking feedback loop.
    // Tall cards remain proportional and can be scrolled into view.
    function applyElementWidth(element) {
      if (!element) return 0;
      var requested = parseFloat(host.style.getPropertyValue('--mg-tile-min')) || 300;
      var available = host.clientWidth || requested;
      var width = Math.min(Math.max(120, requested), available);
      element.style.setProperty('--mg-tile-w', width + 'px');
      var compact = width < 180;
      if (compact && element.contains(document.activeElement) && document.activeElement.closest('.mg-actions')) {
        (element.querySelector('.mg-stage[role="button"]') || element).focus({ preventScroll: true });
      }
      element.classList.toggle('is-compact', compact);
      lastTileWidth = width;
      lastTileRequestedWidth = requested;
      return width;
    }

    function tileWidthInfo() {
      return { effective: lastTileWidth, requested: lastTileRequestedWidth };
    }

    // 视图切换或容器尺寸稳定后再同步一次可用宽度。
    var widthSyncTimer = 0;
    var widthSyncRaf = 0;
    function scheduleWidthSync() {
      var raf = global.requestAnimationFrame ? global.requestAnimationFrame.bind(global) : function (fn) { return global.setTimeout(fn, 16); };
      if (widthSyncRaf) return;
      widthSyncRaf = raf(function () {
        widthSyncRaf = 0;
        syncTileWidths();
        if (widthSyncTimer) global.clearTimeout(widthSyncTimer);
        widthSyncTimer = global.setTimeout(function () { widthSyncTimer = 0; syncTileWidths(); }, 180);
      });
    }

    function syncTileWidth(tile) {
      if (!tile || !tile.element) return;
      applyElementWidth(tile.element);
    }

    function syncTileWidths() {
      tileList().forEach(function (tile) { syncTileWidth(tile); });
      slots.forEach(function (slot) {
        if (slot && slot.used) applyElementWidth(slot.element);
      });
      if (typeof onTileWidth === 'function') {
        try { onTileWidth(tileWidthInfo()); } catch (error) {}
      }
    }
    if (global.addEventListener) global.addEventListener('resize', function () { syncTileWidths(); scheduleWidthSync(); });
    // 宫格可视区大小变化（切视图、工具条换行、手机转屏）时重算一次。
    if (global.ResizeObserver) {
      try {
        var hostObserver = new global.ResizeObserver(function () { scheduleWidthSync(); });
        // host 在 mount() 里才赋值，这里用闭包读它。
        var observeHost = function () {
          if (!host) return false;
          hostObserver.observe(host);
          return true;
        };
        if (!observeHost()) {
          var observeTimer = global.setInterval(function () {
            if (observeHost()) global.clearInterval(observeTimer);
          }, 200);
        }
      } catch (error) {}
    }

    function setState(tile, state, message) {
      tile.state = state;
      if (!isLive(tile)) global.ViewerPolicy.leave(tile);
      if (message !== undefined) tile.error = message || '';
      var element = tile.element;
      element.setAttribute('data-state', state);
      var playing = state === 'playing';
      var busy = state === 'starting' || state === 'connecting';
      var noPermission = tile.device.permission === false;
      element.classList.toggle('is-playing', playing);
      element.classList.toggle('is-busy', busy);
      tile.placeholder.hidden = playing || busy;
      tile.overlay.hidden = !busy && !tile.error;
      tile.buttons.start.hidden = isLive(tile) || state === 'starting';
      tile.buttons.stop.hidden = !isLive(tile) && state !== 'starting';
      tile.buttons.control.hidden = !playing;
      tile.buttons.start.disabled = tile.device.online !== true || noPermission || busy;
      tile.buttons.stop.disabled = false;
      var placeholderText = tile.device.online !== true ? statusText(tile.device) : (noPermission ? tr('仅观看') : tr('未截图'));
      if (tile.error) placeholderText = tile.error;
      tile.placeholderText.textContent = placeholderText;
      tile.overlayText.textContent = tile.error || (state === 'starting' ? tr('正在开始截图…') : tr('正在连接…'));
      var spinner = tile.overlay.querySelector('.mg-spinner');
      if (spinner) spinner.hidden = !busy;
      tile.meta.textContent = statusText(tile.device);
      if (global.lucide) refreshIcons();
      syncToolbar();
    }

    /* ---------------- 播放器 ---------------- */

    function destroyPlayer(tile, keepSnapshot) {
      if (!keepSnapshot && tile.transitionFrame) {
        tile.transitionFrame.dispose();
        tile.transitionFrame = null;
      }
      if (tile.jmuxer) {
        if (RawV2 && RawV2.cancelStartup) RawV2.cancelStartup(tile.jmuxer);
        try { tile.jmuxer.destroy(); } catch (error) {}
        tile.jmuxer = null;
      }
      tile.firstFrameAt = null;
    }

    function ensurePlayer(tile) {
      if (tile.jmuxer) return true;
      var JMuxer = global.JMuxer;
      if (!JMuxer || !tile.video) return false;
      var quality = tile.device && tile.device.quality || {};
      var configuredFps = Number((quality.encoder && quality.encoder.max_fps) || quality.max_fps || quality.fps);
      var fps = isFinite(configuredFps) && configuredFps > 0 ? Math.max(1, Math.min(60, Math.round(configuredFps))) : 24;
      try {
        var player = tile.jmuxer = new JMuxer({
          node: tile.video,
          mode: 'video',
          flushingTime: 0,
          clearBuffer: true,
          maxDelay: Math.max(500, Math.ceil(1000 / fps) + 100),
          fps: fps,
          readFpsFromTrack: true,
          debug: false,
          onReady: function () {
            if (tile.jmuxer !== player) return;
            try {
              if (RawV2.flushStartup && !RawV2.flushStartup(player, tile.video)) requestKeyframe(tile);
            } catch (error) {
              destroyPlayer(tile);
              tile.keyframeSeen = false;
              requestKeyframe(tile);
              return;
            }
            if (tile.video && typeof tile.video.play === 'function') {
              try { var playResult = tile.video.play(); if (playResult && playResult.catch) playResult.catch(function () {}); } catch (error) {}
            }
          },
          onError: function () {
            if (tile.jmuxer !== player || !isLive(tile)) return;
            destroyPlayer(tile);
            tile.keyframeSeen = false;
          }
        });
        player.useServerCadence = true;
      } catch (error) {
        tile.jmuxer = null;
        return false;
      }
      return true;
    }

    /* ---------------- 数据包处理 ---------------- */

    function resetStreamState(tile, keepSnapshot) {
      tile.sequence = 0;
      tile.sequenceSeen = false;
      tile.lastFedSequence = 0;
      tile.lastFedSequenceSeen = false;
      tile.awaitingKeyframe = false;
      tile.keyframeRequestAt = 0;
      tile.configGeneration = 0;
      tile.configGenerationSeen = false;
      tile.keyframeSeen = false;
      tile.packetWidth = tile.packetHeight = 0;
      destroyPlayer(tile, keepSnapshot);
    }

    function acceptPacket(tile, packet) {
      var sequence = Number(packet.sequence) >>> 0;
      var configGeneration = Number(packet.configGeneration) >>> 0;
      var newer = RawV2 ? RawV2.sequenceIsNewer : function (next, current) {
        var distance = (Number(next) - Number(current)) >>> 0;
        return distance !== 0 && distance < 0x80000000;
      };
      if (tile.sequenceSeen && !newer(sequence, tile.sequence)) return false;
      if (tile.configGenerationSeen && configGeneration !== tile.configGeneration && !newer(configGeneration, tile.configGeneration)) return false;
      var generationChanged = tile.configGenerationSeen && configGeneration !== tile.configGeneration;
      tile.sequence = sequence;
      tile.sequenceSeen = true;
      tile.configGeneration = configGeneration;
      tile.configGenerationSeen = true;
      if (packet.discontinuity || generationChanged) {
        // 只在配置真正换代（分辨率/编码参数变化）时重建播放器。
        // 服务端会把 SPS/PPS 前置到每个关键帧，因此 containsConfig 每帧都为真；
        // 若据此重建播放器，就会在每个关键帧黑屏一次（画面持续闪）。
        var transition = global.ScrcpyGateVideoTransition;
        var snapshot = transition && transition.capture(tile.video);
        if (snapshot) {
          if (tile.transitionFrame) tile.transitionFrame.dispose();
          tile.transitionFrame = snapshot;
        }
        resetStreamState(tile, true);
        tile.sequence = sequence;
        tile.sequenceSeen = true;
        tile.configGeneration = configGeneration;
        tile.configGenerationSeen = true;
        if (!ensurePlayer(tile)) return false;
      }
      if (packet.width > 0 && packet.height > 0 &&
          (generationChanged || packet.discontinuity || !tile.packetWidth)) {
        tile.packetWidth = packet.width;
        tile.packetHeight = packet.height;
        syncStageAspect(tile);
      }
      if ((packet.discontinuity || generationChanged) && tile.transitionFrame) {
        // Raw streams have no size metadata; wait for decoded dimensions
        // rather than interpreting 0 x 0 as a landscape transition.
        if (packet.width > 0 && packet.height > 0) {
          var landscape = packet.width >= packet.height;
          var turn = tile.transitionFrame.landscape !== landscape ? (landscape ? -90 : 90) : 0;
          tile.transitionFrame.moveTo(tile.video, turn);
        }
        tile.transitionFrame.revealWhenReady(tile.video);
      }
      return true;
    }

    // 保留上一帧并按观看端限频，避免宫格遇到断帧后一直等待自然关键帧。
    function requestKeyframe(tile) {
      tile.awaitingKeyframe = true;
      var now = Date.now();
      if (!tile.ws || tile.ws.readyState !== 1 || now - tile.keyframeRequestAt < 1000) return;
      tile.keyframeRequestAt = now;
      tile.ws.send(JSON.stringify({ type: 'player_reset' }));
    }

    function feedPacket(tile, data) {
      // 停止/错误后仍可能有在途帧到达，此时不要再重建播放器。
      if (tile.state === 'idle' || tile.state === 'error') return;
      var bytes = new Uint8Array(data);
      if (tile.transport === 'legacy-annexb') {
        if (!ensurePlayer(tile)) return;
        tile.keyframeSeen = true;
        markFrame(tile);
        try { tile.jmuxer.feed({ video: bytes, duration: 0 }); } catch (error) {}
        return;
      }
      if (!RawV2) return;
      var packet;
      try { packet = RawV2.parse(bytes); } catch (error) { return; }
      if (!acceptPacket(tile, packet)) return;
      if (!packet.keyframe) {
        var expectedSequence = ((tile.lastFedSequence + 1) >>> 0) || 1;
        if (!tile.keyframeSeen || tile.awaitingKeyframe || (tile.lastFedSequenceSeen && packet.sequence !== expectedSequence)) {
          requestKeyframe(tile);
          return;
        }
      }
      if (!ensurePlayer(tile)) return;
      try {
        RawV2.feedAccessUnit(tile.jmuxer, tile.video, packet);
      } catch (error) {
        destroyPlayer(tile);
        tile.keyframeSeen = false;
        requestKeyframe(tile);
        return;
      }
      tile.keyframeSeen = true;
      tile.awaitingKeyframe = false;
      tile.lastFedSequence = packet.sequence;
      tile.lastFedSequenceSeen = true;
      markFrame(tile);
    }

    function markFrame(tile) {
      if (tile.state !== 'playing') setState(tile, 'playing');
    }

    /* ---------------- 连接生命周期 ---------------- */

    function clearRetry(tile) {
      if (tile.retryTimer) {
        global.clearTimeout(tile.retryTimer);
        tile.retryTimer = null;
      }
    }

    function stopTile(tile, keepError) {
      tile.requestEpoch = (tile.requestEpoch || 0) + 1;
      clearRetry(tile);
      var token = tile.viewerToken;
      var clientId = tile.clientId;
      var socket = tile.ws;
      tile.ws = null;
      destroyPlayer(tile);
      tile.viewerToken = '';
      tile.clientId = '';
      tile.transport = '';
      tile.retryIndex = 0;
      resetStreamState(tile);
      if (keepError !== true) setState(tile, 'idle', '');
      if (token) {
        // 先释放观看名额，再关闭本地连接。
        return apiCall('sessions.viewer.stop', {
          deviceId: tile.deviceId,
          clientId: clientId,
          viewerToken: token
        }).catch(function () {}).then(function () {
          if (socket) { try { socket.close(); } catch (error) {} }
        });
      }
      if (socket) { try { socket.close(); } catch (error) {} }
      return Promise.resolve();
    }

    function startTile(tile) {
      if (!tile || isLive(tile)) return;
      if (tile.device.online !== true) { onNotice(statusText(tile.device)); return; }
      if (tile.device.permission === false) { onNotice(tr('没有该设备的观看权限')); return; }
      if (liveCount() >= maxLive) { onNotice(tr('最多同时预览 ') + maxLive + tr(' 路，请先停止其他格子')); return; }
      tile.retryIndex = 0;
      setState(tile, 'starting', '');
      return reserveAndOpen(tile, false);
    }

    function reserveAndOpen(tile, retry) {
      var epoch = tile.requestEpoch = (tile.requestEpoch || 0) + 1;
      return apiCall('sessions.viewer.start', { deviceId: tile.deviceId, thumbnail: true, thumbnailFps: thumbnailFps }).then(function (payload) {
        var data = payload && payload.data && typeof payload.data === 'object' ? payload.data : (payload || {});
        if (!active || tiles[tile.deviceId] !== tile || tile.requestEpoch !== epoch || !isLive(tile)) {
          if (data.viewer_token) return apiCall('sessions.viewer.stop', { deviceId: tile.deviceId, viewerToken: data.viewer_token }).catch(function () {});
          return;
        }
        if (data.ok === false) throw new Error(tr('服务端未启动投屏'));
        tile.viewerToken = String(data.viewer_token || '');
        if (retry) {
          // Keep the original watch's idle/visibility deadlines across a network drop.
          if (data.viewer_stop) global.ViewerPolicy.update(data.viewer_stop);
          global.ViewerPolicy.sync();
        } else {
          global.ViewerPolicy.join(tile, function () { return tile.ws; }, stopForPolicy, data.viewer_stop);
        }
        if (tile.requestEpoch !== epoch) return;
        openSocket(tile);
        return tile.state !== 'error';
      }).catch(function (error) {
        if (tile.requestEpoch !== epoch || !active) return;
        var status = error && error.detail && error.detail.status;
        if (retry && status !== 401 && status !== 403 && status !== 404) {
          scheduleRetry(tile);
          return false;
        }
        setState(tile, 'error', (error && error.message) ? error.message : tr('开始截图失败'));
        return false;
      });
    }

    function scheduleRetry(tile) {
      if (tile.retryIndex >= RECONNECT_DELAYS.length) {
        setState(tile, 'error', tr('视频连接已断开'));
        return;
      }
      var epoch = tile.requestEpoch;
      var delay = RECONNECT_DELAYS[tile.retryIndex++];
      setState(tile, 'connecting');
      clearRetry(tile);
      tile.retryTimer = global.setTimeout(function () {
        tile.retryTimer = null;
        if (tile.requestEpoch !== epoch || tile.state !== 'connecting') return;
        // Like the single viewer, acquire a new, one-use reservation per connection.
        reserveAndOpen(tile, true);
      }, delay);
    }

    function openSocket(tile) {
      setState(tile, 'connecting');
      var parts = [];
      if (tile.viewerToken) parts.push('viewer_token=' + encodeURIComponent(tile.viewerToken));
      // view=grid 用于区分宫格观看端与单设备观看端。
      parts.push('view=grid');
      if (global.ScrcpyGateV2 && typeof global.ScrcpyGateV2.browserDeviceId === 'function') {
        parts.push('browser_id=' + encodeURIComponent(global.ScrcpyGateV2.browserDeviceId()));
      }
      var url = wsBase() + '/ws/devices/' + encodeURIComponent(tile.deviceId) + '/video?' + parts.join('&');
      var socket;
      try { socket = new global.WebSocket(url); } catch (error) {
        setState(tile, 'error', tr('无法建立视频连接'));
        return;
      }
      var epoch = tile.requestEpoch;
      socket.binaryType = 'arraybuffer';
      tile.ws = socket;
      socket.onopen = function () {
        if (tile.ws !== socket) return;
        global.ViewerPolicy.sync();
      };
      socket.onmessage = function (event) {
        if (tile.ws !== socket) return;
        if (typeof event.data === 'string') {
          var message;
          try { message = JSON.parse(event.data); } catch (error) { return; }
          if (message.type === 'rate_probe') {
            if (socket.readyState === 1 && typeof message.token === 'string' && message.token) {
              try { socket.send(JSON.stringify({type: 'rate_ack', token: message.token})); } catch (error) {}
            }
            return;
          }
          if (message.type === 'hello') {
            if (message.policy) global.ViewerPolicy.update(message.policy);
            if (tile.ws !== socket) return;
            global.ViewerPolicy.limit(tile, message.limit_seconds);
            tile.transport = String(message.video_transport || '');
            if (message.session) tile.device.quality = message.session.video || tile.device.quality;
            if (message.client_id) tile.clientId = String(message.client_id);
          } else if (message.type === 'viewer_policy') {
            global.ViewerPolicy.limit(tile, message.limit_seconds);
            global.ViewerPolicy.update(message.policy);
          } else if (message.type === 'stream_reset') {
            if (message.video) tile.device.quality = message.video;
            resetStreamState(tile);
            setState(tile, 'connecting');
          }
          return;
        }
        feedPacket(tile, event.data);
      };
      socket.onerror = function () {
        if (tile.ws !== socket) return;
        try { socket.close(); } catch (error) {}
      };
      socket.onclose = async function (event) {
        if (tile.ws !== socket) return;
        tile.ws = null;
        if (tile.state === 'idle') return;
        if (tile.firstFrameAt !== null && tile.video.readyState >= 2 &&
            performance.now() - tile.firstFrameAt >= RECONNECT_STABLE_MS) tile.retryIndex = 0;
        if (tile.viewerToken && !tile.clientId) {
          // A close before hello may leave an unconsumed start reservation.
          apiCall('sessions.viewer.stop', { deviceId: tile.deviceId, viewerToken: tile.viewerToken }).catch(function () {});
        }
        tile.viewerToken = tile.clientId = tile.transport = '';
        resetStreamState(tile);
        var code = event && Number(event.code);
        if (code === 4410 && event.reason === 'session_limit') {
          setState(tile, 'error', tr('已达到连续投屏时限'));
          return;
        }
        if (code === 4412 && /^viewer_(idle|hidden|blur)$/.test(event.reason)) {
          stopForPolicy(event.reason.slice(7));
          return;
        }
        if (global.ScrcpyGateAccess && (code === 1006 || code === 4403)) {
          var accessResult = await global.ScrcpyGateAccess.check();
          if (tile.requestEpoch !== epoch || tile.ws || tile.state === 'idle') return;
          if (accessResult.blocked) {
            setState(tile, 'error', tr('访问已被拒绝，请检查访问权限'));
            return;
          }
        }
        if (code === 4401 || code === 4403 || code === 4410 || code === 4411 || code === 4412) {
          setState(tile, 'error', tr('观看已结束，请重新开始投屏'));
          return;
        }
        scheduleRetry(tile);
      };
    }

    /* ---------------- 对外接口 ---------------- */

    function mount(element, nextControls) {
      host = element || null;
      controls = nextControls || null;
      if (host) host.innerHTML = '';
      tiles = Object.create(null);
      order = [];
      slots = [];
      syncToolbar();
      scheduleWidthSync();
    }

    function render(devices) {
      if (!host) return;
      var next = Array.isArray(devices) ? devices : [];
      var seen = Object.create(null);
      next.forEach(function (device) {
        if (!device || !device.id) return;
        seen[device.id] = true;
        var tile = ensureTile(device);
        if (!tile) return;
        tile.device = device;
        var dot = tile.element.querySelector('.mg-dot');
        if (dot) dot.className = 'mg-dot ' + (device.online === true ? 'on' : device.online === false ? 'off' : 'unknown');
        tile.element.querySelector('.mg-stage').setAttribute('aria-label', noticeText('打开设备 {0} 的单视图', [device.name || device.id]));
        if (isLive(tile) && (device.online !== true || device.permission === false)) stopTile(tile);
        if (!isLive(tile)) setState(tile, tile.state === 'error' ? 'error' : 'idle', tile.state === 'error' ? tile.error : '');
        else tile.meta.textContent = statusText(device);
      });
      order.forEach(function (id) {
        if (seen[id]) return;
        var tile = tiles[id];
        if (tile) { stopTile(tile); if (tile.element && tile.element.parentNode) tile.element.parentNode.removeChild(tile.element); }
        delete tiles[id];
      });
      order = next.filter(function (device) { return device && device.id && tiles[device.id]; }).map(function (device) { return device.id; });
      // 只在实际顺序变化时移动节点：把 <video> 在 DOM 里搬来搬去会打断解码/播放。
      order.forEach(function (id, index) {
        var tile = tiles[id];
        if (!tile || !tile.element) return;
        var current = host.children[index];
        if (current !== tile.element) host.insertBefore(tile.element, current || null);
      });
      // 空坑位永远排在设备卡之后：先按数量增删，再统一排到末尾。
      syncSlots(order.length);
      slots.forEach(function (slot) {
        if (slot && slot.used && slot.element) host.appendChild(slot.element);
      });
      if (global.lucide) refreshIcons();
      syncToolbar();
    }

    function setActive(value) {
      var next = value === true;
      if (active === next) return Promise.resolve();
      active = next;
      alasGeneration += 1;
      alasBusy = false;
      updateAlasPolling(true);
      if (!active) return stopAll();
      syncToolbar();
      return Promise.resolve();
    }

    function stopForPolicy(mode) {
      stopAll();
      onNotice(tr(global.ViewerPolicy.labels[mode]) + ' · ' + tr('宫格观看已停止'));
    }

    function stopAll() {
      batchToken += 1;
      var pending = [];
      order.forEach(function (id) {
        var tile = tiles[id];
        if (tile) pending.push(stopTile(tile));
      });
      syncToolbar();
      // 返回 Promise 让「打开单画面」能等所有观看端真正结束，避免缩略档位残留。
      return Promise.all(pending).catch(function () {});
    }

    /* 一键全部投屏：按列表顺序为在线且有权限的格子起流，受 maxLive 限制。 */
    function startAll() {
      if (!active) return 0;
      var room = maxLive - liveCount();
      if (room <= 0) {
        onNotice(tr('最多同时预览 ') + maxLive + tr(' 路，请先停止其他格子'));
        return 0;
      }
      var candidates = startableTiles();
      if (!candidates.length) {
        onNotice(tr('没有可投屏的设备'));
        return 0;
      }
      var chosen = candidates.slice(0, room);
      var token = ++batchToken;
      chosen.forEach(function (tile, index) {
        global.setTimeout(function () {
          if (!active || token !== batchToken || isLive(tile)) return;
          startTile(tile);
        }, index * 150);
      });
      var skipped = tileList().filter(function (tile) {
        return !isLive(tile) && !(tile.device && tile.device.online === true && tile.device.permission !== false);
      }).length;
      if (candidates.length > chosen.length) {
        onNotice(noticeText('已开始 {0} 台投屏，最多同时预览 {1} 路', [chosen.length, maxLive]));
      } else if (skipped > 0) {
        onNotice(noticeText('已开始 {0} 台投屏，{1} 台设备离线或不可用', [chosen.length, skipped]));
      }
      syncToolbar();
      return chosen.length;
    }

    // Snapshot viewer intent before fetching; per-tile epochs preserve intervening stops.
    function refreshDevices(loadDevices) {
      if (refreshPromise) return refreshPromise;
      if (!active) return Promise.resolve({ cancelled: true });
      var token = ++batchToken;
      var targets = restartableTiles().map(function (tile) { return { tile: tile, epoch: tile.requestEpoch || 0 }; });
      function cancelled() { return !active || token !== batchToken; }
      refreshPromise = Promise.all([Promise.resolve().then(loadDevices || function () {}), refreshAlas(true)]).then(async function (results) {
        var failed = results[1] === false;
        for (var index = 0; index < targets.length; index += 1) {
          if (cancelled()) return { cancelled: true };
          var target = targets[index], tile = target.tile;
          if (tiles[tile.deviceId] !== tile || (tile.requestEpoch || 0) !== target.epoch || tile.device.online !== true || tile.device.permission === false) continue;
          var stopped = stopTile(tile), epoch = tile.requestEpoch;
          await stopped;
          if (cancelled()) return { cancelled: true };
          if (tile.requestEpoch !== epoch || tiles[tile.deviceId] !== tile) continue;
          if (await startTile(tile) === false) failed = true;
        }
        return { cancelled: cancelled(), failed: failed };
      }).finally(function () {
        refreshPromise = null;
        syncToolbar();
      });
      syncToolbar();
      return refreshPromise;
    }

    function refreshAll() {
      return refreshDevices();
    }

    function destroy() {
      if (alasTimer) global.clearInterval(alasTimer);
      alasGeneration += 1;
      document.removeEventListener('visibilitychange', updateAlasPolling);
      alasBusy = false;
      document.removeEventListener('scrcpygate:auth-invalid', destroy);
      global.removeEventListener('scrcpygate:workbench-alas-visibility', onAlasVisibility);
      global.removeEventListener('scrcpygate:workbench-alas-availability', onAlasAvailability);
      global.removeEventListener('pagehide', stopAll);
      batchToken += 1;
      stopAll();
      if (host) host.innerHTML = '';
      tiles = Object.create(null);
      order = [];
      slots = [];
      host = null;
      controls = null;
      active = false;
    }

    function setMaxLive(value) {
      var next = Number(value);
      if (!isFinite(next) || next < 1) return maxLive;
      maxLive = Math.floor(next);
      if (api) api.maxLive = maxLive;
      syncToolbar();
      return maxLive;
    }

    function setThumbnailFps(value) {
      var next = Number(value);
      if (!isFinite(next)) return thumbnailFps;
      thumbnailFps = Math.max(1, Math.min(30, Math.round(next)));
      return thumbnailFps;
    }

    function setOrientation(value) {
      orientation = value === 'device' ? 'device' : 'portrait';
      applyStageAspects();
      return orientation;
    }

    var api = {
      mount: mount,
      render: render,
      setActive: setActive,
      stopAll: stopAll,
      startAll: startAll,
      refreshAll: refreshAll,
      refreshDevices: refreshDevices,
      setMaxLive: setMaxLive,
      setThumbnailFps: setThumbnailFps,
      setOrientation: setOrientation,
      syncTileWidths: syncTileWidths,
      tileWidth: tileWidthInfo,
      destroy: destroy,
      liveCount: liveCount,
      isLive: function (deviceId) { return isLive(tiles[deviceId]); },
      maxLive: maxLive,
      slotCount: slotCount
    };
    document.addEventListener('visibilitychange', updateAlasPolling);
    document.addEventListener('scrcpygate:auth-invalid', destroy);
    global.addEventListener('pagehide', stopAll);
    global.addEventListener('scrcpygate:workbench-alas-visibility', onAlasVisibility);
    global.addEventListener('scrcpygate:workbench-alas-availability', onAlasAvailability);
    if (global.ScrcpyGateV2 && typeof global.ScrcpyGateV2.getWorkbenchAlasVisible === 'function') {
      alasVisible = global.ScrcpyGateV2.getWorkbenchAlasVisible() !== false;
    }
    if (global.ScrcpyGateV2 && global.ScrcpyGateV2.state) {
      alasEnabled = global.ScrcpyGateV2.state.alasEnabled === true;
    }
    return api;
  }

  global.ScrcpyGateMirrorGrid = { create: create, DEFAULT_MAX_LIVE: DEFAULT_MAX_LIVE, DEFAULT_SLOT_COUNT: DEFAULT_SLOT_COUNT };
})(typeof window !== 'undefined' ? window : this);

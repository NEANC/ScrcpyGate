/* Extracted from static/pages/alas.html. */
(function () {
      'use strict';
      var dashboard = window.ScrcpyGateDashboard || {};

      /* ===== 数据模型 ===== */
      var DEVICES = [];
      var USERS = [];
      var CONFIGS = [];
      var RELS = [];

      /* ===== 全局状态 ===== */
      var serviceEnabled = false;
      var serviceKnown = false;
      var connState = 'unchecked';
      var lastCheckText = '—';
      var passwordSet = false;
      var workbenchAlasVisible = true;
      var savedMenus, menuDraft;
      var syncState = 'loading'; /* loading / empty / error / ready */
      var syncTimeText = '—';
      var dataState = 'loading';
      var dataErrorText = '';
      var currentView = 'users';
      var selectedUserId = null;
      var selectedCfgId = null;
      var userFilter = 'all';
      var userQuery = '';
      var cfgQuery = '';
      var linkMode = 'add'; /* add / edit */
      var linkRelId = null;
      var linkPresetUser = null;
      var linkPresetCfg = null;
      var linkGrantContext = '';

      /* ===== 工具函数 ===== */
      function $(id) { return document.getElementById(id); }
      function esc(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      }
      function icon(name) { return '<i data-lucide="' + name + '"></i>'; }
      function refreshIcons() { if (window.lucide) { lucide.createIcons(); } }
      function nowTime() {
        var d = new Date();
        function p(n) { return (n < 10 ? '0' : '') + n; }
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
      }
      function daysUntil(expiryStr) {
        var t = new Date(expiryStr + 'T00:00:00').getTime();
        var now = new Date(); now.setHours(0, 0, 0, 0);
        return Math.round((t - now.getTime()) / 86400000);
      }
      function userById(id) { for (var i = 0; i < USERS.length; i++) { if (USERS[i].id === id) return USERS[i]; } return null; }
      function cfgById(id) { for (var i = 0; i < CONFIGS.length; i++) { if (CONFIGS[i].id === id) return CONFIGS[i]; } return null; }
      function devById(id) { for (var i = 0; i < DEVICES.length; i++) { if (DEVICES[i].id === id) return DEVICES[i]; } return null; }
      function cfgRels(cfgId) { return RELS.filter(function (r) { return r.cfgId === cfgId; }); }
      function userRels(userId) { return RELS.filter(function (r) { return r.userId === userId; }); }
      function userInit(u) { return esc(u.name.substring(0, 1).toUpperCase()); }
      function tr(s) { return window.ScrcpyGateI18n ? window.ScrcpyGateI18n.t(String(s == null ? '' : s)) : String(s == null ? '' : s); }
      function statusText(value, fallbackZh, fallbackEn) {
        return dashboard.statusLabel ? dashboard.statusLabel(value, fallbackZh, fallbackEn) : tr(fallbackZh || value || '未检查');
      }
      function setLoading(btn, on, label) {
        if (!btn) return;
        if (on) {
          if (!btn.getAttribute('data-alas-orig')) { btn.setAttribute('data-alas-orig', btn.innerHTML); }
          btn.classList.add('loading');
          btn.innerHTML = '<span class="alas-spinner"></span>' + (label ? esc(tr(label)) : esc(tr('处理中…')));
        } else {
          btn.classList.remove('loading');
          var orig = btn.getAttribute('data-alas-orig');
          if (orig) { btn.innerHTML = orig; btn.removeAttribute('data-alas-orig'); }
        }
      }
      function toast(msg, type) {
        var wrap = $('alasToastWrap');
        if (!wrap) return;
        var t = document.createElement('div');
        t.className = 'alas-toast ' + (type || 'info');
        t.innerHTML = icon(type === 'success' ? 'circle-check' : (type === 'error' ? 'circle-x' : 'info')) + '<span>' + esc(tr(msg)) + '</span>';
        wrap.appendChild(t);
        refreshIcons();
        requestAnimationFrame(function () { t.classList.add('show'); });
        setTimeout(function () {
          t.classList.add('out');
          setTimeout(function () { if (t.parentNode) { t.parentNode.removeChild(t); } }, 260);
        }, 3000);
      }
      function confirmModal(opts) {
        var modal = $('alasConfirmModal'), mask = $('alasModalMask'), okBtn = $('alasConfirmOk'), cancelBtn = $('alasConfirmCancel');
        $('alasConfirmTitle').textContent = tr(opts.title || '确认操作');
        var body = $('alasConfirmBody');
        body.textContent = '';
        if (opts.bodyNode) {
          body.appendChild(opts.bodyNode);
        } else {
          body.textContent = tr(opts.body || '');
        }
        okBtn.className = 'btn-primary' + (opts.danger ? ' danger' : '');
        okBtn.innerHTML = icon('check') + '<span>' + esc(tr(opts.okText || '确认')) + '</span>';
        okBtn.removeAttribute('data-alas-orig');
        okBtn.onclick = function () {
          if (opts.onConfirm) { opts.onConfirm(function () { closeModal(); }, function (on) { setLoading(okBtn, on, '处理中…'); }); }
          else { closeModal(); }
        };
        cancelBtn.onclick = closeModal;
        modal.classList.add('open');
        mask.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
        modal.hidden = false;
        mask.hidden = false;
        refreshIcons();
      }
      function closeModal() {
        var modal = $('alasConfirmModal'), mask = $('alasModalMask');
        modal.classList.remove('open');
        mask.classList.remove('open');
        setTimeout(function () {
          modal.hidden = true;
          mask.hidden = true;
          modal.setAttribute('aria-hidden', 'true');
        }, 190);
      }
      var drawerOpeners = {};
      function openDrawer(id) {
        var maskId = id === 'alasConnDrawer' ? 'alasConnMask' : 'alasLinkMask';
        if (!$(id).classList.contains('open')) drawerOpeners[id] = document.activeElement;
        $(id).classList.add('open');
        $(maskId).classList.add('open');
        $(id).setAttribute('aria-hidden', 'false');
        $(id).removeAttribute('inert');
        $(maskId).hidden = false;
        var first = $(id).querySelector('button');
        if (first) first.focus({ preventScroll: true });
      }
      function closeDrawer(id) {
        if (id === 'alasConnDrawer') {
          $('alasPassword').value = '';
          $('alasClear').checked = false;
        }
        var maskId = id === 'alasConnDrawer' ? 'alasConnMask' : 'alasLinkMask';
        if ($(id).contains(document.activeElement)) {
          var opener = drawerOpeners[id];
          if (opener && opener.isConnected && !opener.disabled && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
          if ($(id).contains(document.activeElement)) document.activeElement.blur();
        }
        $(id).classList.remove('open');
        $(maskId).classList.remove('open');
        $(id).setAttribute('aria-hidden', 'true');
        $(id).setAttribute('inert', '');
        setTimeout(function () { if (!$(maskId).classList.contains('open')) $(maskId).hidden = true; }, 190);
      }
       function apiError(error) {
         return window.ScrcpyGateAlas.connectionMessage(error.detail?.payload?.detail) ||
           tr(window.ScrcpyGateApi ? window.ScrcpyGateApi.errorMessage(error) : '数据服务不可用');
       }
       /* 改绑到另一台设备＝移动：服务端先回 409（结构化 detail），
          取出来交给二次确认，确认后带 confirmMove 重试。 */
       function alasMoveConfirm(error) {
         var payload = error && error.detail && error.detail.payload;
         var detail = payload && payload.detail;
         if (detail && typeof detail === 'object' && detail.code === 'alas_binding_move_confirm') return detail;
         return null;
       }
       function unwrapData(payload) {
         if (!payload || typeof payload !== 'object') { return {}; }
         return payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : payload;
       }
       function guardService(endpoint) {
         if (!serviceEnabled) { toast('ALAS 服务未启用', 'error'); return false; }
         if (endpoint && !window.ScrcpyGateApi.isConfigured(endpoint)) { toast('接口尚未配置：' + endpoint, 'error'); return false; }
         return true;
       }

       // The ALAS adapter supplies the final editor model.
       function applyOverview(d) {
         USERS = d.users;
         DEVICES = d.devices;
         CONFIGS = d.configs;
         RELS = d.relations;
         serviceKnown = typeof d.serviceEnabled === 'boolean';
         serviceEnabled = serviceKnown && d.serviceEnabled;
         connState = d.connection.state;
         passwordSet = d.passwordSet;
         workbenchAlasVisible = d.workbenchAlasVisible !== false;
         savedMenus = {hiddenTasks:d.hiddenTasks, hiddenWebUIMenus:d.hiddenWebUIMenus};
         $('alasMenuBtn').disabled = false;
         $('alasClearRow').hidden = !passwordSet;
         $('alasKeyWarning').hidden = !d.passwordKey || d.passwordKey.valid !== false;
         lastCheckText = d.syncedAt;
         syncTimeText = d.syncedAt;
          $('alasServiceEnabled').checked = serviceEnabled;
          $('alasWorkbenchVisible').checked = workbenchAlasVisible;
         $('alasBaseUrl').value = d.baseUrl || '';
         dataState = 'ready';
         syncState = CONFIGS.length ? 'ready' : 'empty';
         if (selectedUserId && !userById(selectedUserId)) { selectedUserId = null; }
         if (selectedCfgId && !cfgById(selectedCfgId)) { selectedCfgId = null; }
         if (!selectedUserId && USERS.length) { selectedUserId = USERS[0].id; }
         if (!selectedCfgId && CONFIGS.length) { selectedCfgId = CONFIGS[0].id; }
         alasLastRefreshAt = Date.now();
         if (serviceEnabled) startAlasHeartbeat(); else stopAlasHeartbeat();
         renderAll();
       }
       var overviewRequest = null;
       var alasLastRefreshAt = 0;
       // Only the explicit administrator action may create device bindings.
       var autoBindState = 'idle';
       function maybeAutoBind() {
         if (autoBindState !== 'idle') { return; }
         if (!window.ScrcpyGateApi.isConfigured('alas.autoBind')) { return; }
         if (!serviceEnabled) return;
         autoBindState = 'running';
         window.ScrcpyGateApi.configured('alas.autoBind', { method: 'POST', body: {} }).then(function (payload) {
           var d = unwrapData(payload) || {};
           autoBindState = 'done';
           if (!d.ok) { toast('读取 ALAS 配置失败', 'error'); return; }
           var created = d.created || [];
           var skipped = d.skipped || [];
           if (created.length) {
             toast('已按 ALAS 配置里的 ADB 地址自动绑定 ' + created.length + ' 个配置', 'success');
             // 等本轮 overview 请求收尾（overviewRequest 在 finally 里才清空）再重新拉，否则会被去重。
             window.setTimeout(function () { loadOverview(false).catch(function () {}); }, 0);
             return;
           }
           var conflicts = skipped.filter(function (item) {
             return item && (item.reason === 'device_conflict' || item.reason === 'ambiguous');
           });
           if (conflicts.length) {
             toast('有 ' + conflicts.length + ' 个配置需要人工确认（关联设备不一致或匹配不唯一）', 'info');
           } else toast('没有可新增的匹配，请核对设备和配置', 'info');
         }).catch(function () { autoBindState = 'done'; toast('读取 ALAS 配置失败', 'error'); });
       }
       // Full reads are reserved for initial loading, explicit refreshes and catalog changes.
       function loadOverview(showMessage) {
         var background = dataState === 'ready' && (USERS.length || DEVICES.length || CONFIGS.length || RELS.length);
         if (overviewRequest) return overviewRequest;
         if (!background) {
           dataState = 'loading'; syncState = 'loading'; renderAll();
         }
         overviewRequest = window.ScrcpyGateApi.configured('alas.overview').then(function (payload) {
           applyOverview(payload);
           if (showMessage) { toast('ALAS 数据已刷新', 'success'); }
           return payload;
         }).catch(function (error) {
           dataErrorText = apiError(error);
           if (background) {
             // 刷新失败不清空当前数据，也不切换骨架屏；保留最后一次可用状态。
             dataState = 'ready';
             syncState = CONFIGS.length ? 'ready' : 'error';
             if (showMessage) toast(dataErrorText, 'error');
             return Promise.reject(error);
           }
           dataState = 'error'; syncState = 'error';
           USERS = []; DEVICES = []; CONFIGS = []; RELS = []; selectedUserId = null; selectedCfgId = null; serviceEnabled = false; serviceKnown = false;
           renderAll();
           toast(dataErrorText, 'error');
           throw error;
         }).finally(function () { overviewRequest = null; });
         return overviewRequest;
       }

      /* ===== 统计与渲染 ===== */
      function computeStats() {
        var userIds = {}, cfgIds = {}, conflictIds = Object.create(null), availableCount = 0, i;
        for (i = 0; i < RELS.length; i++) { userIds[RELS[i].userId] = 1; cfgIds[RELS[i].cfgId] = 1; }
        for (i = 0; i < CONFIGS.length; i++) {
          if (CONFIGS[i].available) { availableCount++; }
          if (new Set(cfgRels(CONFIGS[i].id).map(function (r) { return r.device; }).filter(Boolean)).size > 1) { conflictIds[CONFIGS[i].id] = 1; }
        }
        return {
          available: availableCount,
          users: Object.keys(userIds).length,
          allocated: Object.keys(cfgIds).length,
          conflicts: Object.keys(conflictIds).length,
          conflictsList: CONFIGS.filter(function (c) { return conflictIds[c.id] === 1; })
        };
      }
       function connChipState() {
         var message = window.ScrcpyGateAlas.connectionMessage(connState);
         if (message) return { cls: 'offline', text: message };
         var map = {
           unchecked: { cls: 'alas-none', text: statusText('unknown') },
           connected: { cls: 'online', text: statusText('connected') },
           timeout: { cls: 'offline', text: statusText('timeout') },
           invalid_url: { cls: 'alas-none', text: tr('地址无效') },
           http_error: { cls: 'offline', text: statusText('http_error') }
         };
        return map[connState] || map.unchecked;
      }
       function renderStats() {
         var s = computeStats();
         var c = connChipState();
        /* 状态条 */
        var dot = $('alasStatusDot');
        dot.className = 'alas-status-dot ' + (c.cls === 'online' ? 'ok' : (c.cls === 'alas-none' ? '' : 'bad'));
         $('alasWebUI').hidden = !serviceEnabled;
         $('alasStatusWebUI').textContent = dataState === 'error' ? statusText('unreachable', '不可用', 'Unavailable') : (dataState === 'loading' ? tr('加载中…') : c.text);
         $('alasStatusService').textContent = dataState === 'ready' ? (serviceKnown ? (serviceEnabled ? tr('已启用') : statusText('disabled')) : statusText('unknown')) : tr('未加载');
        $('alasStatusConfigs').textContent = CONFIGS.length + ' 个配置';
        $('alasStatusConflict').textContent = s.conflicts + ' 个归属冲突';
        $('alasStatusConflictWrap').classList.toggle('warning', s.conflicts > 0);
         $('alasStatusSync').textContent = syncTimeText === '从未' ? tr('从未') : syncTimeText;
        /* 视图徽标 */
        $('alasTabUsersBadge').textContent = USERS.length;
        $('alasTabConfigsBadge').textContent = CONFIGS.length;
         $('alasUsersTotal').textContent = dataState === 'error' ? tr('数据服务不可用') : (dataState === 'loading' ? tr('正在加载…') : USERS.length + ' ' + tr('个可授权账户'));
        /* 冲突警告条 */
        var banner = $('alasConflictBanner');
        banner.hidden = s.conflicts === 0;
        $('alasConflictBannerText').textContent = tr('发现 ') + s.conflicts + ' ' + tr('条配置归属冲突');
        /* 连接抽屉内状态 */
         $('alasLastCheckText').textContent = lastCheckText;
        var chipEl = $('alasConnResultChip');
        chipEl.className = 'inline-chip ' + (c.cls === 'online' ? 'online' : (c.cls === 'alas-none' ? 'alas-none' : 'offline'));
        chipEl.textContent = c.text;
        var svcChip = $('alasServiceChip');
         if (svcChip) {
           svcChip.className = 'chip ' + (!serviceKnown ? 'info' : (serviceEnabled ? 'ok' : 'warn'));
          svcChip.textContent = !serviceKnown ? statusText('unknown') : (serviceEnabled ? tr('当前已启用') : statusText('disabled'));
         }
         var workbenchChip = $('alasWorkbenchChip');
         if (workbenchChip) {
           workbenchChip.className = 'chip ' + (workbenchAlasVisible ? 'ok' : 'warn');
           workbenchChip.textContent = workbenchAlasVisible ? tr('工作台显示') : tr('工作台已隐藏');
         }
         $('alasSyncBtn').disabled = !serviceEnabled || !window.ScrcpyGateApi.isConfigured('alas.overview');
         $('alasCheckConnBtn').disabled = !window.ScrcpyGateApi.isConfigured('alas.connection.check');
         $('alasRefreshAllBtn').disabled = !window.ScrcpyGateApi.isConfigured('alas.overview');
         $('alasAddRelBtn').disabled = !window.ScrcpyGateApi.isConfigured('alas.relations.create');
         $('alasSavePermBtn').disabled = !serviceEnabled || !window.ScrcpyGateApi.isConfigured('alas.relations.update');
         $('alasCfgRefreshState').disabled = !serviceEnabled || !window.ScrcpyGateApi.isConfigured('alas.config.status');
         $('alasCfgPrimaryBtn').disabled = !serviceEnabled || !window.ScrcpyGateApi.isConfigured('alas.config.action');
       }
       function userStatusChip(u) {
          if (u.status === 'disabled') { return { cls: 'danger', text: statusText('disabled') }; }
          if (u.status === 'expired') { return { cls: 'danger', text: statusText('expired') }; }
          if (!u.expiry) { return { cls: 'ok', text: statusText('normal') }; }
          var d = daysUntil(u.expiry);
         if (d < 0) { return { cls: 'danger', text: statusText('expired') }; }
         if (d <= 30) { return { cls: 'warn', text: tr('剩 ' + d + ' 天') }; }
         return { cls: 'ok', text: statusText('normal') };
       }
       function renderUsers() {
         var list = $('alasUserList');
         if (dataState === 'loading') { list.innerHTML = '<div class="alas-list-empty">正在加载用户数据…</div>'; return; }
         if (dataState === 'error') { list.innerHTML = '<div class="alas-list-empty">' + esc(dataErrorText || '数据服务不可用') + '</div>'; return; }
        var out = '', i;
        var q = userQuery.toLowerCase();
        var conflictIds = computeStats().conflictsList.map(function (c) { return c.id; });
        for (i = 0; i < USERS.length; i++) {
          var u = USERS[i];
          var rels = userRels(u.id);
          var linked = rels.length > 0;
          if (userFilter === 'linked' && !linked) { continue; }
          if (userFilter === 'unlinked' && linked) { continue; }
          if (userFilter === 'conflict') {
            var inConflict = false;
            for (var k = 0; k < rels.length; k++) { if (conflictIds.indexOf(rels[k].cfgId) >= 0) { inConflict = true; break; } }
            if (!inConflict) { continue; }
          }
          if (q && (u.name.toLowerCase().indexOf(q) === -1) && (u.role.indexOf(q) === -1)) { continue; }
          var st = userStatusChip(u);
          var sel = selectedUserId === u.id ? ' active' : '';
          var roleTxt = u.role === 'admin' ? '管理员' : '普通用户';
           var expiryTxt = u.role === 'admin' ? '长期有效' : (u.expiry ? (st.text === '正常' || st.text === '已停用' ? '到期 ' + u.expiry : st.text + ' ' + u.expiry) : st.text);
          out += '<button class="alas-list-button' + sel + '" type="button" aria-pressed="' + (selectedUserId === u.id) + '" aria-controls="alasUserDetail" data-uid="' + esc(u.id) + '">'
            + '<span class="alas-list-avatar">' + userInit(u) + '</span>'
            + '<span class="alas-list-main"><strong data-i18n-skip>' + esc(u.name) + '</strong><span>' + esc(roleTxt + ' · ' + expiryTxt) + '</span></span>'
            + '<span class="alas-list-meta">' + (rels.length ? rels.length + ' 个配置' : '未关联') + '</span>'
            + '</button>';
        }
         if (!out) {
           out = '<div class="alas-list-empty">' + icon('search-x') + '<div>' + (USERS.length ? '没有匹配的用户' : '暂无用户数据') + '</div></div>';
        }
        list.innerHTML = out;
        refreshIcons();
      }
      function restoreListFocus(listId, attribute, value) {
        var buttons = $(listId).querySelectorAll('.alas-list-button');
        for (var i = 0; i < buttons.length; i++) {
          if (buttons[i].getAttribute(attribute) === value) {
            buttons[i].focus({ preventScroll: true });
            return;
          }
        }
      }
      function stateText(value) {
        var state = String(value || '').toLowerCase();
        if (state === 'running') { return statusText('running'); }
        if (state === 'connected' || state === 'online') { return statusText('connected'); }
        if (state === 'stopped' || state === 'idle') { return statusText('stopped'); }
        if (state === 'error') { return statusText('error'); }
        if (state === 'unreachable' || state === 'disconnected') { return statusText('unreachable'); }
        if (state === 'disabled' || state === 'unconfigured') { return statusText(state); }
        return statusText('unknown');
      }
      function renderRelList() {
        if (!selectedUserId) { return; }
        var list = $('alasRelList');
        var u = userById(selectedUserId);
        var rels = userRels(selectedUserId);
        // 管理员自动获得全部 ALAS 配置权限。自动绑定（按 ALAS 配置里的 ADB 地址）落下的
        // 关联是真实绑定行：先列出它们（可编辑/可解除），剩下的 ALAS 配置仍按「自动授权」展示。
        if (u && u.role === 'admin') {
          var autoCfg = CONFIGS.filter(function (c) { return c.available; });
          var boundIds = {};
          rels.forEach(function (r) { boundIds[r.cfgId] = true; });
          var remaining = autoCfg.filter(function (c) { return !boundIds[c.id]; });
          $('alasRelCount').textContent = rels.length + ' 个已绑定 · ' + remaining.length + ' 个自动授权';
          var out = '';
          for (var i = 0; i < rels.length; i++) { out += relRowHtml(rels[i]); }
          out += remaining.map(function (c) {
            return '<div class="alas-assignment-row">'
              + '<div class="alas-assignment-main"><strong data-i18n-skip>' + esc(c.name) + '</strong><span>自动授权 · 无需关联</span></div>'
              + '<div class="alas-assignment-main"><strong>' + stateText(c.state) + '</strong><span>运行状态</span></div>'
              + '<div class="alas-permissions"><span class="chip info">管理员权限</span></div>'
              + '</div>';
          }).join('');
          list.innerHTML = out || '<div class="alas-rel-empty">ALAS 配置目录为空</div>';
          refreshIcons();
          return;
        }
        $('alasRelCount').textContent = rels.length + ' 个配置';
        if (!rels.length) {
          list.innerHTML = '<div class="alas-rel-empty">该用户暂无关联的 ALAS 配置</div>';
          return;
        }
        var html = '';
        for (var j = 0; j < rels.length; j++) { html += relRowHtml(rels[j]); }
        list.innerHTML = html;
        refreshIcons();
      }
      /* 单条关联行：管理员与普通用户共用（管理员行因此也能编辑/解除）。 */
      function relRowHtml(r) {
        var cfg = cfgById(r.cfgId);
        if (!cfg) { return ''; }
        var dev = devById(r.device);
        var conflictIds = computeStats().conflictsList.map(function (c) { return c.id; });
        var isConflict = conflictIds.indexOf(r.cfgId) >= 0;
        var subTxt = (r.def ? '默认配置' : '普通配置') + (isConflict ? ' · 归属冲突' : '');
        return '<div class="alas-assignment-row" data-rid="' + esc(r.id) + '">'
          + '<div class="alas-assignment-main"><strong data-i18n-skip>' + esc(cfg.name) + '</strong><span>' + esc(subTxt) + '</span></div>'
          + '<div class="alas-assignment-main"><strong data-i18n-skip>' + esc(dev ? dev.name : '设备未绑定') + '</strong><span>绑定设备</span></div>'
          + '<div class="alas-assignment-main"><strong>' + stateText(cfg.state) + '</strong><span>运行状态</span></div>'
          + '<div class="alas-permissions">'
          + '<span class="chip ' + (r.run ? 'ok' : '') + '">' + (r.run ? '允许运行' : '仅查看') + '</span>'
          + '<span class="chip ' + (r.edit ? 'info' : '') + '">' + (r.edit ? '允许编辑' : '不可编辑') + '</span>'
          + '</div>'
          + '<div class="alas-row-actions">'
          + '<button class="alas-row-action" type="button" data-rel-edit-btn="' + esc(r.id) + '" title="编辑关联" aria-label="编辑关联">' + icon('pencil') + '</button>'
          + '<button class="alas-row-action danger" type="button" data-rel-del-btn="' + esc(r.id) + '" title="解除关联" aria-label="解除关联">' + icon('trash-2') + '</button>'
          + '</div></div>';
      }
       function renderUserDetail() {
         $('alasExpiredNote').hidden = true;
         if (!selectedUserId || !userById(selectedUserId)) {
           $('alasUserDetailAvatar').textContent = '—'; $('alasUserDetailName').textContent = tr('请选择用户'); $('alasUserDetailMeta').textContent = dataState === 'error' ? tr('数据服务不可用') : tr('暂无可显示的用户'); $('alasRelList').innerHTML = '<div class="alas-rel-empty">' + esc(tr('暂无配置关联')) + '</div>'; $('alasRelCount').textContent = '0 ' + tr('个配置'); $('alasAddRelBtn').disabled = true; return;
         }
        var u = userById(selectedUserId);
        $('alasUserDetailAvatar').textContent = userInit(u);
        $('alasUserDetailName').textContent = u.name;
        var st = userStatusChip(u);
        var rels = userRels(u.id);
        var roleTxt = u.role === 'admin' ? '管理员' : '普通用户';
         var expiryTxt = u.role === 'admin' ? '长期有效' : (u.expiry ? (st.text === '正常' || st.text === '已停用' ? '到期 ' + u.expiry : st.text + ' · ' + u.expiry) : st.text);
        $('alasUserDetailMeta').textContent = roleTxt + ' · ' + expiryTxt + ' · ' + rels.length + ' 个配置';
        $('alasAdminNote').hidden = u.role !== 'admin';
        $('alasAddRelBtn').hidden = u.role === 'admin';
        var showExpiryNotice = u.role !== 'admin' && u.status === 'expired' && rels.length > 0;
        $('alasExpiredNote').hidden = !showExpiryNotice;
        $('alasExpiredNoteText').textContent = showExpiryNotice ? tr('账户已到期，请检查已关联的 ALAS 配置运行状态') : '';
        var conflictIds = computeStats().conflictsList.map(function (c) { return c.id; });
        var hasConflict = false, conflictCfgName = '';
        for (var i = 0; i < rels.length; i++) {
          if (conflictIds.indexOf(rels[i].cfgId) >= 0) {
            hasConflict = true;
            var c0 = cfgById(rels[i].cfgId);
            conflictCfgName = c0 ? c0.name : '';
            break;
          }
        }
        $('alasUserAlert').hidden = !hasConflict;
        if (hasConflict) {
          $('alasUserAlertText').textContent = '「' + conflictCfgName + '」存在历史归属冲突';
        }
        renderRelList();
        refreshIcons();
      }
       function renderConfigs() {
         var list = $('alasCfgList');
        var out = '', i;
        var q = cfgQuery.toLowerCase();
        if (syncState === 'loading') {
          var sk = '';
          for (i = 0; i < 3; i++) {
            sk += '<div class="alas-list-empty" style="padding:18px 12px"><span class="alas-skeleton alas-skeleton-line" style="display:inline-block;width:70%"></span></div>';
          }
          list.innerHTML = sk;
          return;
        }
         if (syncState === 'error') {
           list.innerHTML = '<div class="alas-error-bar">' + icon('alert-triangle') + '<span>' + esc(dataErrorText || '配置目录同步失败，请重试') + '</span><button class="row-btn" type="button" id="alasCfgRetryBtn">' + icon('rotate-cw') + '<span>重试</span></button></div>';
          refreshIcons();
          var rb = $('alasCfgRetryBtn');
          if (rb) { rb.onclick = function () { if (!guardService('alas.overview')) { return; } runSync(); }; }
          return;
        }
        if (syncState === 'empty') {
          var needsSetup = serviceKnown && !serviceEnabled;
          if (needsSetup || connChipState().cls !== 'online') {
            list.innerHTML = '<div class="alas-sync-state">' + icon('plug') + '<div>' + esc(tr(needsSetup ? 'ALAS 服务未启用' : 'ALAS 服务未连接'))
              + '</div><button type="button" class="btn-ghost" id="alas-empty-connect">' + esc(tr('连接设置')) + '</button></div>';
            $('alas-empty-connect').onclick = function () { $('alasConnBtn').click(); };
          } else {
            list.innerHTML = '<div class="alas-sync-state">' + icon('folder-open') + '<div>ALAS 配置目录为空</div><small>点击右上角刷新目录重试</small></div>';
          }
          refreshIcons();
          return;
        }
        var shown = 0;
        for (i = 0; i < CONFIGS.length; i++) {
          var cfg = CONFIGS[i];
          if (q && cfg.name.toLowerCase().indexOf(q) === -1) { continue; }
          shown++;
          var rels = cfgRels(cfg.id);
          var sel = selectedCfgId === cfg.id ? ' active' : '';
          var ownerTxt = rels.length ? (rels.length > 1 ? '多人共享' : (userById(rels[0].userId) ? userById(rels[0].userId).name : '—')) : '未分配';
          var devTxt = devById(cfg.device) ? devById(cfg.device).name : '设备未绑定';
          var runCls = cfg.state === 'running' ? 'ok' : (cfg.state === 'error' || cfg.state === 'unreachable' ? 'warn' : (cfg.state === 'unknown' ? 'unknown' : ''));
          var runTxt = stateText(cfg.state);
          var linkedOnly = !cfg.available && rels.length > 0;
          out += '<button class="alas-list-button' + sel + '" type="button" aria-pressed="' + (selectedCfgId === cfg.id) + '" aria-controls="alasCfgDetail" data-cid="' + esc(cfg.id) + '">'
            + '<span class="alas-list-main"><strong><span data-i18n-skip>' + esc(cfg.name) + '</span>' + (linkedOnly ? ' <small style="color:var(--admin-faint);font-weight:400">· 仅关联记录</small>' : '') + '</strong>'
            + '<span>' + esc(ownerTxt + ' · ' + devTxt) + '</span></span>'
            + '<span class="chip ' + runCls + '">' + runTxt + '</span>'
            + '</button>';
        }
        if (!shown) {
           out = '<div class="alas-list-empty">' + icon('search-x') + '<div>' + (CONFIGS.length ? '没有匹配的配置' : '暂无配置数据') + '</div></div>';
        }
        list.innerHTML = out;
        refreshIcons();
      }
      function stopReasonText(cfg) {
        if (!cfg.stopReason) { return ''; }
        if (cfg.stopReason === 'expired') { return '停止原因：账户到期，ALAS 自动停止'; }
        if (cfg.stopReason === 'permission') { return '停止原因：权限不足'; }
        if (cfg.stopReason === 'device') { return '停止原因：绑定设备失效'; }
        return String(cfg.stopReason);
      }
       function renderCfgDetail() {
         if (!selectedCfgId || !cfgById(selectedCfgId)) { $('alasCfgDetailName').textContent = tr('请选择配置'); $('alasCfgDetailChips').innerHTML = ''; ['alasCfgOwner','alasCfgDevice','alasCfgDefault','alasCfgRun','alasCfgEdit','alasCfgError','alasCfgRunTask'].forEach(function (id) { $(id).textContent = '—'; }); $('alasCfgOpenAlas').disabled = true; $('alasCfgPrimaryBtn').disabled = true; $('alasCfgGuardBtn').disabled = true; return; }
        var cfg = cfgById(selectedCfgId);
        $('alasCfgDetailName').textContent = cfg.name;
        $('alasCfgGuardBtn').disabled = !serviceEnabled;
        $('alasCfgGuardBtn').setAttribute('aria-pressed', cfg.guardEnabled ? 'true' : 'false');
        $('alasCfgGuardBtn').innerHTML = icon(cfg.guardEnabled ? 'shield-off' : 'shield-check') + '<span>' + esc(tr(cfg.guardEnabled ? '关闭异常恢复' : '开启异常恢复')) + '</span>';
        var rels = cfgRels(cfg.id);
        var dev = devById(cfg.device);
        function permissionSummary(key, yes, no) {
          if (!rels.length) return '未设置';
          var count = rels.filter(function (r) { return r[key]; }).length;
          return count === rels.length ? yes : (count ? count + ' / ' + rels.length : no);
        }
        $('alasCfgOwner').textContent = rels.map(function (r) {
          var user = userById(r.userId);
          return user ? user.name : r.userId;
        }).join('、') || '未分配';
        $('alasCfgDevice').textContent = dev ? dev.name : '未绑定';
        $('alasCfgDefault').textContent = permissionSummary('def', '是', '否');
        $('alasCfgRun').textContent = permissionSummary('run', '允许', '不允许');
        $('alasCfgEdit').textContent = permissionSummary('edit', '允许', '不允许');
        var errText = stopReasonText(cfg);
        var errEl = $('alasCfgError');
        errEl.textContent = errText || '无错误';
        errEl.classList.toggle('err', !!errText);
        /* 头部 chips：运行状态 + 运行状态 */
        var runCls = cfg.state === 'running' ? 'ok' : (cfg.state === 'error' ? 'warn' : (cfg.state === 'unknown' ? 'unknown' : ''));
        var runTxt = stateText(cfg.state);
        $('alasCfgDetailChips').innerHTML =
          '<span class="chip ' + runCls + '">' + runTxt + '</span>'
          + '<span class="chip ' + (cfg.available ? 'info' : 'cyan') + '">' + (cfg.available ? '已发现' : '仅关联记录') + '</span>'
          + (rels.length > 1 ? '<span class="chip info">多人共享</span>' : '');
         $('alasCfgRunTask').textContent = cfg.task || '—';
        var assignBtn = $('alasCfgAssignBtn');
        if (assignBtn) { assignBtn.hidden = !cfg.available; }
         $('alasCfgOpenAlas').disabled = !serviceEnabled || !cfg.available;
        var btn = $('alasCfgPrimaryBtn');
        btn.disabled = !serviceEnabled || !cfg.available;
        if (!['running','stopped','error'].includes(cfg.state)) {
          btn.className = 'btn-primary';
          btn.innerHTML = icon('refresh-cw') + '<span>' + esc(tr('刷新状态')) + '</span>';
        } else if (cfg.state === 'running') {
          btn.className = 'btn-primary danger';
          btn.innerHTML = icon('square') + '<span>停止配置</span>';
        } else if (cfg.state === 'error') {
          btn.className = 'btn-primary danger';
          btn.innerHTML = icon('rotate-cw') + '<span>重启异常配置</span>';
        } else {
          btn.className = 'btn-primary';
          btn.innerHTML = icon('play') + '<span>启动配置</span>';
        }
        btn.removeAttribute('data-alas-orig');
        refreshIcons();
      }
      function renderAll() {
        renderStats();
        renderUsers();
        renderUserDetail();
        renderConfigs();
        if (selectedCfgId) { renderCfgDetail(); }
      }
      // setSelectedGuard updates one configuration's persisted recovery preference.
      function setSelectedGuard() {
        var cfg = cfgById(selectedCfgId);
        if (!cfg || !window.ScrcpyGateApi) { return; }
        var enabled = !cfg.guardEnabled;
        var btn = $('alasCfgGuardBtn');
        btn.disabled = true;
        window.ScrcpyGateApi.request('/api/admin/alas/guard', { method: 'PUT', body: { config: cfg.name, enabled: enabled } })
          .then(function () { cfg.guardEnabled = enabled; renderCfgDetail(); toast(enabled ? '已开启异常恢复' : '已关闭异常恢复', 'success'); })
          .catch(function () { toast('保存异常恢复设置失败', 'error'); })
          .finally(function () { if (btn.isConnected) { btn.disabled = false; } });
      }
      /* ===== 视图切换 ===== */
      function switchView(v) {
        currentView = v;
        var tabs = document.querySelectorAll('.alas-tab');
        for (var i = 0; i < tabs.length; i++) {
          var on = tabs[i].getAttribute('data-view') === v;
          tabs[i].classList.toggle('active', on);
          tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
        }
        $('alasViewUsers').hidden = v !== 'users';
        $('alasViewConfigs').hidden = v !== 'configs';
        if (v === 'users') { renderUsers(); renderUserDetail(); }
        if (v === 'configs') { renderConfigs(); if (selectedCfgId) { renderCfgDetail(); } }
      }
      /* ===== 关联抽屉 ===== */
      function fillSelect(sel, opts, val) {
        var html = '';
        for (var i = 0; i < opts.length; i++) {
          html += '<option value="' + esc(opts[i].value) + '"' + (opts[i].value === val ? ' selected' : '') + '>' + esc(opts[i].label) + '</option>';
        }
        sel.innerHTML = html;
      }
      function userHasDeviceView(userId, deviceId) {
        var user = userById(userId);
        if (!user || !deviceId) return false;
        if (user.role === 'admin' || user.deviceIds === null) return true;
        return (user.deviceIds || []).indexOf(String(deviceId)) >= 0;
      }
      function sharedDeviceConflict(configId, userId, deviceId) {
        return !!deviceId && cfgRels(configId).some(function (r) {
          return r.userId !== userId && r.device && String(r.device) !== String(deviceId);
        });
      }
      function syncLinkForm() {
        var userId = $('alasLinkUser').value;
        var deviceId = $('alasLinkDevice').value;
        var configId = $('alasLinkConfig').value;
        var user = userById(userId);
        var device = devById(deviceId);
        var config = cfgById(configId);
        var complete = !!(user && device && config);
        $('alasLinkSummary').hidden = !complete;
        if (complete) {
          $('alasLinkSummaryText').textContent = user.name + ' 将通过 ' + device.name + ' 使用 ' + config.name;
        }
        var needsView = !!(user && device) && !userHasDeviceView(userId, deviceId);
        var grantContext = userId + ':' + deviceId;
        if (grantContext !== linkGrantContext) {
          $('alasLinkGrantView').checked = needsView;
          linkGrantContext = grantContext;
        }
        $('alasLinkViewNotice').hidden = !needsView;
        if (needsView) $('alasLinkViewText').textContent = user.name + ' 尚不能观看 ' + device.name + '，建议随关联一并授予。';
        var sharedConflict = config && sharedDeviceConflict(config.id, userId, deviceId);
        var deviceConflict = !!(config && config.device && String(config.device) !== String(deviceId));
        $('alasLinkDeviceWarn').hidden = !sharedConflict && !deviceConflict;
        if (sharedConflict) {
          $('alasLinkDeviceWarnText').textContent = tr('共享配置必须关联同一台设备');
        } else if (deviceConflict) {
          var occupied = devById(String(config.device));
          $('alasLinkDeviceWarnText').textContent = '该配置当前绑定到 ' + (occupied ? occupied.name : String(config.device)) + '。保存时不会静默覆盖。';
        }
        var permissions = [];
        $('alasLinkEdit').checked = $('alasLinkRun').checked;
        if ($('alasLinkRun').checked) permissions.push('运行与编辑');
        if ($('alasLinkDefault').checked) permissions.push('默认配置');
        $('alasLinkPermissionSummary').textContent = permissions.length ? permissions.join(' · ') : '无操作权限';
        $('alasLinkSaveBtn').disabled = !complete || !!sharedConflict;
      }
       function openLinkDrawer(mode, relId, presetUser, presetCfg) {
        linkMode = mode;
        linkRelId = relId;
        linkPresetUser = presetUser || null;
        linkPresetCfg = presetCfg || null;
        $('alasLinkTitle').textContent = mode === 'edit' ? '编辑关联' : '新增关联';
        $('alasLinkSubtitle').textContent = mode === 'edit' ? '调整设备和访问权限' : '为用户连接设备与 ALAS 配置';
        $('alasLinkSaveBtn').querySelector('span').textContent = mode === 'edit' ? '保存更改' : '创建关联';
        var rel = null, u = null, cfg = null;
        if (mode === 'edit' && relId) { rel = RELS.filter(function (r) { return r.id === relId; })[0] || null; }
        if (rel) {
          u = userById(rel.userId);
          cfg = cfgById(rel.cfgId);
        } else if (presetUser) {
          u = userById(presetUser);
        } else if (presetCfg) {
          cfg = cfgById(presetCfg);
        }
        // 新建只允许普通用户；编辑时把该关联自己的用户也放进来 —— 自动绑定给管理员落下的
        // 关联行同样要能改设备（否则下拉框里没有管理员，保存会报「请选择关联用户」）。
        var userOpts = [{ value: '', label: '选择用户' }].concat(USERS.filter(function (item) {
          return item.role !== 'admin' || (mode === 'edit' && rel && item.id === rel.userId);
        }).map(function (item) { return { value: item.id, label: item.name }; }));
        var devOpts = [{ value: '', label: '选择设备' }].concat(DEVICES.map(function (item) { return { value: item.id, label: item.name + (item.online === true ? '' : '（' + tr(item.connectionLabel || (item.online === false ? '离线' : '未检查')) + '）') }; }));
        var cfgOpts = [{ value: '', label: '选择 ALAS 配置' }].concat(CONFIGS.filter(function (item) { return item.available; }).map(function (item) { return { value: item.id, label: item.name + (item.task && item.task !== '—' ? ' · ' + item.task : '') }; }));
        fillSelect($('alasLinkUser'), userOpts, u ? u.id : '');
        fillSelect($('alasLinkDevice'), devOpts, (rel && rel.device) || (cfg && cfg.device) || '');
        var cfgVal = '';
        if (rel && cfg && cfg.available) { cfgVal = cfg.id; }
        else if (cfg && cfg.available) { cfgVal = cfg.id; }
        fillSelect($('alasLinkConfig'), cfgOpts, cfgVal);
        $('alasLinkRun').checked = rel ? (rel.run && rel.edit) : true;
        $('alasLinkEdit').checked = $('alasLinkRun').checked;
        $('alasLinkDefault').checked = rel ? rel.def : !!(u && userRels(u.id).length === 0);
        $('alasLinkGrantView').checked = false;
        linkGrantContext = '';
        $('alasLinkUser').disabled = mode === 'edit' || !!presetUser;
        $('alasLinkConfig').disabled = mode === 'edit';
        $('alasLinkAdvanced').open = mode === 'edit';
        syncLinkForm();
        openDrawer('alasLinkDrawer');
        refreshIcons();
        setTimeout(function () {
          var target = !$('alasLinkUser').disabled && !$('alasLinkUser').value ? $('alasLinkUser') : !$('alasLinkDevice').value ? $('alasLinkDevice') : $('alasLinkConfig');
          target.focus();
        }, 60);
      }
       function saveLinkRel(done) {
         var userId = $('alasLinkUser').value;
         var device = $('alasLinkDevice').value;
         var cfgSel = $('alasLinkConfig').value;
         if (!userId) { toast('请选择关联用户', 'error'); return false; }
         if (!device) { toast('请选择关联设备', 'error'); return false; }
         if (!cfgSel) { toast('请选择 ALAS 配置', 'error'); return false; }
         var cfg = cfgById(cfgSel);
         if (!cfg) { toast('请选择有效的配置', 'error'); return false; }
         var cfgId = cfg.id;
         if (sharedDeviceConflict(cfgId, userId, device)) {
           toast(tr('共享配置必须关联同一台设备'), 'error');
           return false;
         }
         var endpoint = linkMode === 'edit' ? 'alas.relations.update' : 'alas.relations.create';
         if (!guardService(endpoint)) { return false; }
         var fullAccess = $('alasLinkRun').checked;
         var body = { userId: userId, configId: cfgId, deviceId: device || null, canRun: fullAccess, canEdit: fullAccess, isDefault: $('alasLinkDefault').checked, grantView: $('alasLinkGrantView').checked };
         var options = { method: linkMode === 'edit' ? 'PATCH' : 'POST', body: body };
         if (linkMode === 'edit') { options.params = { id: linkRelId }; }
         function retryWithMove(loading, close) {
           var retryBody = {};
           Object.keys(body).forEach(function (key) { retryBody[key] = body[key]; });
           retryBody.confirmMove = true;
           var retryOptions = { method: options.method, body: retryBody };
           if (options.params) { retryOptions.params = options.params; }
           window.ScrcpyGateApi.configured(endpoint, retryOptions).then(function (result) {
             closeDrawer('alasLinkDrawer');
             return loadOverview(false).then(function () { return result; });
           }).then(function (result) {
             loading(false); close();
             var issue = result.push_setup && (result.push_setup.status === 'error' || result.push_setup.reason === 'manual_config_preserved');
             toast(issue ? '关联已移动，ALAS 推送未自动写入' : '配置关联已移动到新设备', issue ? 'info' : 'success');
             if (done) { done(); }
           }).catch(function (error) {
             loading(false);
             toast(apiError(error), 'error');
             if (done) { done(error); }
           });
         }
         window.ScrcpyGateApi.configured(endpoint, options).then(function (result) { closeDrawer('alasLinkDrawer'); return loadOverview(false).then(function () { return result; }); }).then(function (result) { var issue = result.push_setup && (result.push_setup.status === 'error' || result.push_setup.reason === 'manual_config_preserved'); toast(issue ? '关联已保存，ALAS 推送未自动写入' : '配置关联已保存', issue ? 'info' : 'success'); if (done) { done(); } }).catch(function (error) {
           var move = alasMoveConfirm(error);
           if (move) {
             confirmModal({
               title: '移动配置绑定',
               body: move.message || '该配置当前绑定到其他设备，保存会把它移动过来。',
               okText: '移动并保存',
               danger: true,
               onConfirm: function (close, loading) { loading(true); retryWithMove(loading, close); }
             });
             if (done) { done(error); }
             return;
           }
           toast(apiError(error), 'error');
           if (done) { done(error); }
         });
         return true;
       }
       // Refresh just the affected instance after a command or an explicit status check.
       async function refreshInstance(id) {
         const config = cfgById(id);
         if (!config) return;
         const update = await window.ScrcpyGateApi.configured('alas.config.status', {params:{id}});
         if (cfgById(id) !== config) return;
         statusPoll = null;
         Object.assign(config, update);
         renderAll();
         return config;
       }
       // Keep the confirmation, command and refresh bound to the same instance.
       function performConfigAction(action, successText) {
         if (!selectedCfgId || !guardService('alas.config.action')) { return; }
         var cfg = cfgById(selectedCfgId);
        confirmModal({ title: action === 'stop' ? '停止配置' : (action === 'restart' ? '重启异常配置' : '启动配置'), body: '确定对配置「' + (cfg ? cfg.name : '') + '」执行此操作？', danger: action !== 'start', okText: action === 'stop' ? '停止' : (action === 'restart' ? '重启' : '启动'), onConfirm: function (close, loading) {
           loading(true);
           window.ScrcpyGateApi.configured('alas.config.action', { method: 'POST', params: { id: cfg.id }, body: { action: action, configId: cfg.id, deviceId: cfg && (cfg.deviceId || cfg.device) || '' } }).then(function () { return refreshInstance(cfg.id); }).then(function () { loading(false); close(); toast(successText, 'success'); }).catch(function (error) { loading(false); toast(apiError(error), 'error'); });
         } });
       }
       // Unknown or unreachable states need a live check before offering a start or stop.
       function runPrimaryCfg() {
         var cfg = cfgById(selectedCfgId);
         if (!cfg) { return; }
         if (!['running','stopped','error'].includes(cfg.state)) {
           $('alasCfgRefreshState').click();
           return;
         }
         performConfigAction(cfg.state === 'running' ? 'stop' : (cfg.state === 'error' ? 'restart' : 'start'), cfg.state === 'running' ? '配置已停止' : (cfg.state === 'error' ? '配置已重启' : '配置已启动'));
       }
       function deleteRelation(relId) {
         if (!guardService('alas.relations.delete')) { return; }
         window.ScrcpyGateApi.configured('alas.relations.delete', { method: 'DELETE', params: { id: relId }, body: { relationId: relId } }).then(function (result) { return loadOverview(false).then(function () { return result; }); }).then(function (result) {
           var cleanup = result && result.push_cleanup;
           var warning = cleanup && (cleanup.status === 'error' || cleanup.reason === 'manual_config_preserved');
           toast(warning ? '关联已删除；ALAS 推送配置需检查或停用后重试' : '关联已删除', warning ? 'info' : 'success');
         }).catch(function (error) { toast(apiError(error), 'error'); });
       }
      // An absent password reuses the credential only on the same endpoint.
      function connectionBody() {
        var body = {baseUrl: $('alasBaseUrl').value.trim()};
        if ($('alasClear').checked) body.password = '';
        else if ($('alasPassword').value) body.password = $('alasPassword').value;
        return body;
      }
       function runSync(done) {
         if (!guardService('alas.overview')) { return; }
         var btn = $('alasSyncBtn'); setLoading(btn, true, '同步中…');
         loadOverview(false).then(function () { if (done) { done(syncState); } toast(CONFIGS.length ? '配置目录已同步' : 'ALAS 配置目录为空', CONFIGS.length ? 'success' : 'info'); }).catch(function () { if (done) { done('error'); } }).finally(function () { setLoading(btn, false); renderAll(); });
       }
       function refreshAll() {
         var btn = $('alasRefreshAllBtn'); if (!window.ScrcpyGateApi.isConfigured('alas.overview')) { toast('接口尚未配置：alas.overview', 'error'); return; }
         setLoading(btn, true, '刷新中…'); loadOverview(true).finally(function () { setLoading(btn, false); renderAll(); });
       }
      /* ===== 事件绑定 ===== */
      var i;
      document.querySelectorAll('.alas-tab').forEach(function (tab) {
        tab.addEventListener('click', function () { switchView(tab.getAttribute('data-view')); });
      });
      // Filter the loaded labels locally, preserving changes outside the search results.
      function filterMenu() {
        const query = $('alasMenuSearch').value.trim().toLowerCase();
        const rows = $('alasMenuRows');
        for (const row of rows.rows) row.hidden = !row.textContent.toLowerCase().includes(query);
        if (rows.rows.length) $('alasMenuEmpty').hidden = !!rows.querySelector('tr:not([hidden])');
        rows.closest('.alas-menu-list').scrollTop = 0;
      }

      // Keep rules for other ALAS versions or offline profiles available for removal.
      async function loadMenu() {
        const draft = menuDraft, config = $('alasMenuConfig').value;
        const status = $('alasMenuStatus');
        $('alasMenuRows').replaceChildren();
        $('alasMenuEmpty').hidden = true;
        status.textContent = tr('加载中…');
        let data = {}, message = '';
        if (config) {
          try {
            data = await window.ScrcpyGateApi.request('/api/admin/alas/menu', {query:{config}, cache:false});
          } catch (error) {
            message = apiError(error);
          }
        } else message = tr('请先连接 ALAS');
        if (draft !== menuDraft || config !== $('alasMenuConfig').value) return;
        status.textContent = message;
        const names = new Map((data.items || []).map(t => [t.id, t.label]));
        const tasks = new Set((data.user_tasks || []).map(t => t.id));
        const ids = new Set([...names.keys(), ...draft.hiddenTasks, ...draft.hiddenWebUIMenus]);
        for (const id of ids) {
          const row = $('alasMenuRows').insertRow();
          const label = names.get(id) || id;
          const heading = document.createElement('th');
          heading.scope = 'row';
          heading.textContent = label;
          if (label !== id) heading.append(Object.assign(document.createElement('small'), {textContent:id}));
          row.append(heading);
          for (const key of ['hiddenTasks', 'hiddenWebUIMenus']) {
            const cell = row.insertCell();
            const user = key === 'hiddenTasks';
            if (user && !tasks.has(id) && !draft[key].has(id)) {
              cell.textContent = '—';
              continue;
            }
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.name = key;
            box.value = id;
            box.checked = draft[key].has(id);
            box.setAttribute('aria-label', tr(user ? '普通用户' : '原生 WebUI') + ' · ' + label);
            const control = document.createElement('label');
            control.append(box);
            cell.append(control);
          }
        }
        filterMenu();
      }

      // A draft spans all profiles. Closing the dialog discards unsaved changes.
      $('alasMenuBtn').onclick = function () {
        menuDraft = {hiddenTasks:new Set(savedMenus.hiddenTasks), hiddenWebUIMenus:new Set(savedMenus.hiddenWebUIMenus)};
        const select = $('alasMenuConfig');
        select.replaceChildren(...CONFIGS.filter(c => c.available).map(c => new Option(c.name, c.id)));
        if (cfgById(selectedCfgId)?.available) select.value = selectedCfgId;
        select.hidden = !select.length;
        $('alasMenuSearch').value = '';
        $('alasMenuSave').disabled = true;
        $('alasMenu').showModal();
        loadMenu();
      };
      $('alasMenuConfig').onchange = loadMenu;
      $('alasMenuSearch').oninput = filterMenu;
      // Update the draft without clearing selections from a different profile.
      $('alasMenuRows').onchange = function ({target}) {
        const entries = menuDraft[target.name];
        if (target.checked) entries.add(target.value);
        else entries.delete(target.value);
        $('alasMenuSave').disabled = false;
      };
      // Reset the draft only. Saving is still required.
      $('alasMenuReset').onclick = function () {
        menuDraft.hiddenTasks.clear();
        menuDraft.hiddenWebUIMenus.clear();
        for (const box of $('alasMenuRows').querySelectorAll('input')) box.checked = false;
        $('alasMenuSave').disabled = false;
      };
      // Save only the menu rules, independently from the connection and its credentials.
      $('alasMenuSave').onclick = async function () {
        const body = {hiddenTasks:[...menuDraft.hiddenTasks], hiddenWebUIMenus:[...menuDraft.hiddenWebUIMenus]};
        setLoading(this, true, '保存中…');
        try {
          await window.ScrcpyGateApi.configured('alas.settings.update', {method:'PUT', body});
          savedMenus = body;
          $('alasMenu').close();
          toast('菜单设置已保存', 'success');
        } catch (error) { $('alasMenuStatus').textContent = apiError(error); }
        finally { setLoading(this, false); }
      };

      $('alasConnBtn').addEventListener('click', function () { openDrawer('alasConnDrawer'); });
      document.querySelectorAll('[data-close-drawer]').forEach(function (btn) {
        btn.addEventListener('click', function () { closeDrawer(btn.getAttribute('data-close-drawer')); });
      });
      document.querySelectorAll('.alas-drawer-mask').forEach(function (mask) {
        mask.addEventListener('click', function () {
          var drawerId = mask.id === 'alasConnMask' ? 'alasConnDrawer' : 'alasLinkDrawer';
          closeDrawer(drawerId);
        });
      });
      $('alasModalMask').addEventListener('click', closeModal);
      $('alasModalClose').addEventListener('click', closeModal);
      document.addEventListener('keydown', function (e) {
        if ($('alasTasks').open || $('alasMenu').open) return;
        if (e.key === 'Escape') {
          if (!$('alasConfirmModal').hidden) closeModal();
          else if ($('alasLinkDrawer').classList.contains('open')) closeDrawer('alasLinkDrawer');
          else if ($('alasConnDrawer').classList.contains('open')) closeDrawer('alasConnDrawer');
        }
        if (e.key === 'Tab' && $('alasConfirmModal').hidden) {
          var dialog = $('alasLinkDrawer').classList.contains('open') ? $('alasLinkDrawer') :
            ($('alasConnDrawer').classList.contains('open') ? $('alasConnDrawer') : null);
          if (!dialog) return;
          var nodes = Array.prototype.filter.call(dialog.querySelectorAll('button, input, select, textarea, [tabindex]'), function (node) {
            return !node.disabled && !node.hidden && node.tabIndex >= 0 && node.getClientRects().length;
          });
          if (!nodes.length) return;
          var first = nodes[0], last = nodes[nodes.length - 1];
          if (!dialog.contains(document.activeElement) || (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
            e.preventDefault();
            (e.shiftKey ? last : first).focus();
          }
        }
      });

      $('alasRefreshAllBtn').addEventListener('click', refreshAll);
       $('alasSyncBtn').addEventListener('click', function () {
         if (!guardService('alas.overview')) { return; }
         runSync();
       });

      $('alasClear').addEventListener('change', function () {
        if (this.checked) $('alasPassword').value = '';
      });
      $('alasPassword').addEventListener('input', function () { $('alasClear').checked = false; });
      $('alasCheckConnBtn').addEventListener('click', async function () {
        setLoading(this, true, '检查中…');
        try {
          var result = await window.ScrcpyGateApi.configured('alas.connection.check', {method:'POST', body:connectionBody()});
          connState = result.state;
          lastCheckText = result.checkedAt;
          toast(connState === 'connected' ? '连接检查成功' : connChipState().text, connState === 'connected' ? 'success' : 'error');
        } catch (error) { toast(apiError(error), 'error'); }
        finally { setLoading(this, false); renderStats(); }
      });
      $('alasSaveConnBtn').addEventListener('click', async function () {
        var body = connectionBody();
        body.enabled = $('alasServiceEnabled').checked;
        body.workbenchAlasVisible = $('alasWorkbenchVisible').checked;
        setLoading(this, true, '保存中…');
        try {
          const saved = await window.ScrcpyGateApi.configured('alas.settings.update', {method:'PUT', body});
          closeDrawer('alasConnDrawer');
          applyOverview(saved);
          toast('连接设置已保存', 'success');
        } catch (error) { toast(apiError(error), 'error'); }
        finally { setLoading(this, false); renderStats(); }
      });
      $('alasUserSearch').addEventListener('input', function () {
        userQuery = this.value;
        renderUsers();
      });
      $('alasUserFilter').addEventListener('change', function () {
        userFilter = this.value;
        renderUsers();
      });
      $('alasUserList').addEventListener('click', function (e) {
        var btn = e.target.closest('.alas-list-button');
        if (!btn) { return; }
        var uid = btn.getAttribute('data-uid');
        selectedUserId = uid;
        renderUsers();
        renderUserDetail();
        restoreListFocus('alasUserList', 'data-uid', uid);
      });
      $('alasRelList').addEventListener('click', function (e) {
        var btn = e.target.closest('[data-rel-edit-btn]');
        if (btn) { openLinkDrawer('edit', btn.getAttribute('data-rel-edit-btn')); return; }
        var del = e.target.closest('[data-rel-del-btn]');
        if (del) {
          var rid = del.getAttribute('data-rel-del-btn');
          var rel = RELS.filter(function (r) { return r.id === rid; })[0];
          if (!rel) { return; }
          var cfg = cfgById(rel.cfgId);
          var u = userById(rel.userId);
          confirmModal({
            title: '删除配置关联',
            body: '确定删除「' + (u ? u.name : '') + '」对配置「' + (cfg ? cfg.name : '') + '」的关联？',
            danger: true,
            okText: '删除',
            onConfirm: function (close, loading) {
              loading(true);
               deleteRelation(rid);
               close();
               loading(false);
            }
          });
        }
      });
      $('alasRelList').addEventListener('change', function (e) {
        var target = e.target;
        if (target.hasAttribute('data-rel-run')) {
          var rid1 = target.getAttribute('data-rel-run');
          for (var i = 0; i < RELS.length; i++) { if (RELS[i].id === rid1) { RELS[i].run = target.checked; } }
          toast('已更新运行权限，点击“保存用户 ALAS 权限”生效', 'info');
        }
        if (target.hasAttribute('data-rel-edit')) {
          var rid2 = target.getAttribute('data-rel-edit');
          for (var j = 0; j < RELS.length; j++) { if (RELS[j].id === rid2) { RELS[j].edit = target.checked; } }
          toast('已更新编辑权限，点击“保存用户 ALAS 权限”生效', 'info');
        }
      });
      $('alasAddRelBtn').addEventListener('click', function () {
        if (!selectedUserId) { toast('请先在左侧选择用户', 'error'); return; }
        var u = userById(selectedUserId);
        if (u && u.role === 'admin') { toast('管理员无需单独建立配置关联', 'info'); return; }
        if (!serviceEnabled) { toast('尚未配置 ALAS，请先在“连接设置”中填写 WebUI 地址 并启用服务', 'info'); return; }
        if (!CONFIGS.length) { toast('尚未发现 ALAS 配置，请先检查连接并刷新配置目录', 'info'); return; }
        openLinkDrawer('add', null, selectedUserId, null);
      });
      $('alasSavePermBtn').addEventListener('click', function () {
        if (!selectedUserId) { toast('请先选择用户', 'error'); return; }
        var btn = this;
         if (!window.ScrcpyGateApi.isConfigured('alas.relations.bulkUpdate')) { toast('接口尚未配置：alas.relations.bulkUpdate', 'error'); return; }
         setLoading(btn, true, '保存中…');
         window.ScrcpyGateApi.configured('alas.relations.bulkUpdate', { method: 'PATCH', body: { userId: selectedUserId, relations: userRels(selectedUserId).map(function (r) { return { id: r.id, canRun: !!r.run, canEdit: !!r.edit, isDefault: !!r.def }; }) } }).then(function () { return loadOverview(false); }).then(function () { toast('用户 ALAS 权限已保存', 'success'); }).catch(function (error) { toast(apiError(error), 'error'); }).finally(function () { setLoading(btn, false); });
      });

      $('alasCfgSearch').addEventListener('input', function () {
        cfgQuery = this.value;
        renderConfigs();
      });
      $('alasCfgList').addEventListener('click', function (e) {
        var btn = e.target.closest('.alas-list-button');
        if (!btn) { return; }
        var cid = btn.getAttribute('data-cid');
        selectedCfgId = cid;
        renderConfigs();
        renderCfgDetail();
        restoreListFocus('alasCfgList', 'data-cid', cid);
      });
      $('alasCfgPrimaryBtn').addEventListener('click', runPrimaryCfg);
      $('alasCfgGuardBtn').addEventListener('click', setSelectedGuard);
      $('alasCfgAssignBtn').addEventListener('click', function () {
        if (!selectedCfgId) { toast('请先选择配置', 'error'); return; }
        openLinkDrawer('add', null, null, selectedCfgId);
      });
      $('alasCfgRefreshState').addEventListener('click', function () {
        if (!selectedCfgId) { return; }
         if (!guardService('alas.config.status')) { return; }
        var btn = this;
        setLoading(btn, true, '刷新中…');
         refreshInstance(selectedCfgId).then(function (cfg) {
           if (!cfg) return;
           toast(cfg.stopReason || '状态已刷新', cfg.stopReason ? 'error' : 'success');
         }).catch(function (error) { toast(apiError(error), 'error'); }).finally(function () { setLoading(btn, false); });
      });
      $('alasCfgOpenAlas').addEventListener('click', function () {
        $('alasTaskTitle').textContent = selectedCfgId;
        $('alasTasks').showModal();
        window.ScrcpyGateAlas.open(selectedCfgId);
      });
      // A queued close can arrive after the next instance has opened.
      $('alasTasks').addEventListener('close', function () {
        if (!this.open) window.ScrcpyGateAlas.close();
      });

      function filterConflictUsers() {
        if (currentView !== 'users') { switchView('users'); }
        userFilter = 'conflict';
        var sel = $('alasUserFilter');
        if (sel) { sel.value = 'conflict'; }
        renderUsers();
        toast('已筛选归属冲突相关的用户', 'info');
      }
      $('alasConflictBannerBtn').addEventListener('click', filterConflictUsers);
      $('alasStatusConflictWrap').addEventListener('click', filterConflictUsers);
      $('alasUserAlertBtn').addEventListener('click', filterConflictUsers);

      $('alasLinkUser').addEventListener('change', syncLinkForm);
      $('alasLinkDevice').addEventListener('change', syncLinkForm);
      $('alasLinkConfig').addEventListener('change', function () {
        var config = cfgById($('alasLinkConfig').value);
        if (config && config.device && !$('alasLinkDevice').value) $('alasLinkDevice').value = String(config.device);
        syncLinkForm();
      });
      ['alasLinkRun', 'alasLinkDefault'].forEach(function (id) {
        $(id).addEventListener('change', syncLinkForm);
      });
      $('alasLinkSaveBtn').addEventListener('click', function () {
        var btn = this;
         setLoading(btn, true, '保存中…');
         var ok = saveLinkRel(function () { setLoading(btn, false); });
         if (!ok) { setLoading(btn, false); }
      });

      /* ===== ALAS 心跳:周期同步配置状态,页面常驻时保持数据新鲜 ===== */
      var ALAS_HEARTBEAT_MS = 120000;
      var ALAS_VISIBLE_REFRESH_MIN_MS = 60000;
      var alasHeartbeatTimer = null;
      var statusPoll = null;
      // A poll that started before a full refresh must not overwrite newer data.
      async function refreshCachedStatus() {
        if (overviewRequest) return;
        const configs = CONFIGS;
        const poll = statusPoll = {};
        alasLastRefreshAt = Date.now();
        const snapshot = await window.ScrcpyGateApi.configured('alas.cached');
        if (poll !== statusPoll || configs !== CONFIGS || overviewRequest) return;
        if (!snapshot.enabled) {
          serviceEnabled = false;
          $('alasServiceEnabled').checked = false;
          connState = 'unchecked';
          stopAlasHeartbeat();
        }
        for (const config of configs) {
          Object.assign(config, snapshot.states.get(config.name) || {state:'unknown',task:'',stopReason:null});
        }
        renderAll();
      }
      // Pause polling when the page is hidden or connection settings are being edited.
      function startAlasHeartbeat() {
        stopAlasHeartbeat();
        alasHeartbeatTimer = window.setInterval(function () {
          if ($('alasConnDrawer').classList.contains('open') || document.visibilityState !== 'visible') { return; }
          if (dataState === 'loading') { return; }
          refreshCachedStatus().catch(function () {});
        }, ALAS_HEARTBEAT_MS);
      }
      function stopAlasHeartbeat() {
        if (alasHeartbeatTimer) { window.clearInterval(alasHeartbeatTimer); alasHeartbeatTimer = null; }
      }
      document.addEventListener('visibilitychange', function () {
        if (alasHeartbeatTimer && !$('alasConnDrawer').classList.contains('open') && document.visibilityState === 'visible' && Date.now() - alasLastRefreshAt >= ALAS_VISIBLE_REFRESH_MIN_MS) {
          refreshCachedStatus().catch(function () {});
        }
      });

      /* ===== 初始化 ===== */
       renderStats();
       renderAll();
      $('alasMatchBtn').onclick = function () {
        if (!serviceEnabled) { toast('请先连接 ALAS', 'info'); return; }
        if (autoBindState !== 'running') { autoBindState = 'idle'; maybeAutoBind(); }
      };
      loadOverview(false).catch(function () {});

       if (window.ScrcpyGateI18n && typeof window.ScrcpyGateI18n.on === 'function') {
         window.ScrcpyGateI18n.on(function () { renderAll(); });
       }
     })();

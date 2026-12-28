/* Extracted from static/pages/users.html. */
(function () {
      'use strict';
      if (window.lucide) { lucide.createIcons(); }
      var dashboard = window.ScrcpyGateDashboard || {};

      /* ---------- 数据模型：仅由真实接口填充 ---------- */
      var DEVICE_POOL = [];
      var ALAS_POOL = [];
      var USERS = [];
      var usersLoading = false;
      var PAGE_SIZE = 12;
      var state = { q: '', role: 'all', status: 'all', page: 1 };
      var EMPTY_ROW_HTML = '<div id="users-empty" class="table-empty"><i data-lucide="user-x"></i><span>未找到匹配的用户</span><button class="empty-btn" type="button" id="clear-filters"><i data-lucide="rotate-ccw"></i>清除筛选</button></div>';

      /* ---------- 工具 ---------- */
      function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
          return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
      }
      function userById(id) { for (var i = 0; i < USERS.length; i++) { if (USERS[i].id === id) return USERS[i]; } return null; }
      function deviceById(id) { for (var i = 0; i < DEVICE_POOL.length; i++) { if (DEVICE_POOL[i].id === id) return DEVICE_POOL[i]; } return null; }
      function configById(id) { for (var i = 0; i < ALAS_POOL.length; i++) { if (ALAS_POOL[i].id === id) return ALAS_POOL[i]; } return null; }
      function apiError(error) { return window.ScrcpyGateApi ? window.ScrcpyGateApi.errorMessage(error) : '数据服务不可用'; }
      /* 到期「剩余天数」统一按日历日算：到期时间按本地 23:59:59 存，
         用时长除 86400 再向上取整会多出一天（列表 31 天 vs 编辑弹窗 30 天）。
         与编辑弹窗的 expiryDayIndex - todayDayIndex 保持同一口径。 */
      function localDayIndex(date) {
        return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
      }
      function calendarDaysUntil(value) {
        if (value == null || value === '') return null;
        var date;
        if (typeof value === 'number' || /^[+-]?\d+(?:\.\d+)?$/.test(String(value).trim())) {
          var numeric = Number(value);
          if (!isFinite(numeric)) return null;
          date = new Date(Math.abs(numeric) >= 1000000000000 ? numeric : numeric * 1000);
        } else {
          var m = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
          date = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(String(value).replace(' ', 'T'));
        }
        return isNaN(date.getTime()) ? null : localDayIndex(date) - localDayIndex(new Date());
      }
      function catalogStatus(value) {
        if (value && typeof value === 'object') {
          if (typeof value.online === 'boolean') return value.online ? 'online' : 'offline';
          value = value.status || value.state || value.health;
        }
        var state = String(value == null ? '' : value).trim().toLowerCase();
        if (['online', 'healthy', 'connected', 'running', 'ready', 'ok'].indexOf(state) >= 0) return 'online';
        if (['offline', 'unreachable', 'disconnected', 'error', 'disabled', 'failed'].indexOf(state) >= 0) return 'offline';
        return 'unknown';
      }
      function catalogStatusChip(state, alas, label) {
        var suffix = alas ? (state === 'online' ? 'alas-ok' : (state === 'offline' ? 'alas-err' : 'alas-none')) : state;
        var text = dashboard.statusLabel ? dashboard.statusLabel(state) : (state === 'online' ? '在线' : (state === 'offline' ? '离线' : '未检查'));
        if (label) text = esc(window.ScrcpyGateI18n ? window.ScrcpyGateI18n.t(label) : label);
        return '<span class="status-chip ' + suffix + '"><span class="mini-dot"></span>' + text + '</span>';
      }
      function normalizeUser(u) {
        u = u || {};
        return {
          id: u.id,
          username: u.username || u.userName || u.email || u.id || '—',
          qq: String(u.qq || ''),
          name: u.name || u.displayName || u.username || '—',
          role: u.role || 'user',
          enabled: u.enabled !== false,
          passwordReminderPending: u.passwordReminderPending === true || u.password_reminder_pending === true,
          mustChangePassword: u.mustChangePassword === true || u.must_change_password === true,
          // 用户列表里的「显示 ALAS」：只影响界面显隐，不参与权限判定。
          // 服务端可能是 0/1 或字符串，统一折算（0 表示隐藏）。
          alasVisible: !(u.alasVisible === false || u.alas_visible === false
            || u.alasVisible === 0 || u.alas_visible === 0
            || u.alasVisible === '0' || u.alas_visible === '0'
            || u.alasVisible === 'false' || u.alas_visible === 'false'),
          status: u.enabled === false ? 'disabled' : (u.status === 'disabled' ? 'disabled' : (u.status || computeStatus(u.expiry))),
          expiry: u.expiry || u.expiresAt || '',
          remainingDays: u.remainingDays != null
            ? Number(u.remainingDays)
            : calendarDaysUntil(u.expiresAt != null ? u.expiresAt : (u.expires_at != null ? u.expires_at : (u.expiry || ''))),
          expirationState: u.expirationState || u.expiration_state || '',
          lastLoginAt: u.lastLoginAt || u.last_login_at || null,
          lastLoginIp: u.lastLoginIp || u.last_login_ip || '',
          deviceIds: u.role === 'admin' || u.deviceIds === null ? null : (u.deviceIds || (u.devices || []).map(function (d) { return d.id || d; })),
          devicePermissions: u.role === 'admin' ? null : (u.devicePermissions || []).map(function (permission) {
            return {
              deviceId: String(permission.deviceId || permission.device_id || ''),
              canView: permission.canView !== false && permission.can_view !== false,
              canControl: permission.canControl === true || permission.can_control === true
            };
          }).filter(function (permission) { return !!permission.deviceId; }),
          configIds: u.role === 'admin' || u.configIds === null ? null : (u.configIds || (u.configs || []).map(function (c) { return c.id || c; })),
          // 编辑弹窗要回读「绑的是哪条配置、哪台设备」，所以把关联明细一起带上。
          configs: u.role === 'admin' ? [] : (u.configs || []).map(function (c) {
            c = c || {};
            return {
              id: String(c.id || c.configId || c.config_name || ''),
              name: String(c.name || c.id || c.configId || ''),
              deviceId: String(c.deviceId || c.device_id || ''),
              canRun: c.canRun !== false && c.can_run !== false,
              canEdit: c.canEdit === true || c.can_edit === true,
              isDefault: c.isDefault === true || c.is_default === true
            };
          }).filter(function (c) { return !!c.id; })
        };
      }
      function loadUsers() {
        if (usersLoading) return usersLoading;
        usersLoading = window.ScrcpyGateApi.configured('users.list', { query: { include: 'devices,alas' } }).then(function (payload) {
          var data = window.ScrcpyGateApi.list(payload);
          USERS = data.map(normalizeUser).filter(function (u) { return !!u.id; });
          // 选择器必须来自完整目录，而不是只从已有授权记录反推。
          // 否则新设备/新配置永远无法授予尚无记录的用户。
          DEVICE_POOL = (Array.isArray(payload.devices) ? payload.devices : []).map(function (d) {
            var status = catalogStatus(d);
            return { id: String(d.id || d.public_id || d.device_id || ''), name: d.name || d.display_name || d.id, model: d.model || '—', connectionLabel: d.connectionLabel, status: status, online: status === 'online' ? true : (status === 'offline' ? false : null) };
          }).filter(function (d) { return !!d.id; });
          ALAS_POOL = (Array.isArray(payload.configs) ? payload.configs : []).map(function (c) {
            var id = typeof c === 'string' ? c : (c.id || c.config_name || c.name);
            var status = catalogStatus(c);
            return { id: String(id || ''), name: typeof c === 'string' ? c : (c.name || c.config_name || id), status: status, online: status === 'online' ? true : (status === 'offline' ? false : null) };
          }).filter(function (c) { return !!c.id; });
          render();
          return USERS;
        }).catch(function (error) {
          USERS = []; DEVICE_POOL = []; ALAS_POOL = [];
          render(); showToast(apiError(error), 'error'); throw error;
        }).finally(function () { usersLoading = false; });
        return usersLoading;
      }
      function avatarLetter(name) { var a = Array.from(String(name || '?')); return a.length ? a[0] : '?'; }
      function statusLabel(s) { return dashboard.statusLabel ? dashboard.statusLabel(s) : (s === 'expired' ? '已到期' : (s === 'expiring' ? '即将到期' : (s === 'disabled' ? '已停用' : '正常'))); }
      function computeStatus(expiry) {
        var today = new Date(); today.setHours(0, 0, 0, 0);
        var d = new Date(String(expiry) + 'T00:00:00');
        if (isNaN(d.getTime())) return 'normal';
        var days = Math.round((d - today) / 86400000);
        if (days < 0) return 'expired';
        if (days <= 30) return 'expiring';
        return 'normal';
      }
      function formatLoginAt(value) {
        if (!value) return '从未登录';
        var raw = String(value).trim();
        var date;
        if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
          var numeric = Number(raw);
          date = new Date(Math.abs(numeric) >= 1000000000000 ? numeric : numeric * 1000);
        } else {
          date = new Date(raw.replace(' ', 'T'));
        }
        if (isNaN(date.getTime())) return String(value);
        return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0') + ' ' + String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0') + ':' + String(date.getSeconds()).padStart(2, '0');
      }
      function remainingChip(u) {
        if (u.role === 'admin' || u.expirationState === 'permanent' || u.remainingDays === null || isNaN(u.remainingDays)) return '<span class="expiry-chip good">长期有效</span>';
        var days = Math.max(0, Math.floor(Number(u.remainingDays)));
        var cls = u.status === 'expired' || u.status === 'disabled' || days <= 7 ? 'danger' : (days <= 30 ? 'warn' : 'good');
        /* 0 天与编辑弹窗一致读作「今天到期」 */
        var text = u.status === 'expired' ? '已到期' : (days === 0 ? '今天到期' : days + ' 天');
        return '<span class="expiry-chip ' + cls + '">' + text + '</span>';
      }

      /* ---------- toast ---------- */
      function showToast(msg, type) {
        var root = document.getElementById('toast-root');
        if (!root) return;
        var icon = type === 'success' ? 'check-circle' : (type === 'error' ? 'alert-circle' : 'info');
        var t = document.createElement('div');
        t.className = 'toast ' + (type || 'info');
        t.innerHTML = '<i data-lucide="' + icon + '"></i><span></span>';
        t.querySelector('span').textContent = msg;
        root.appendChild(t);
        if (window.lucide) { lucide.createIcons(); }
        requestAnimationFrame(function () { t.classList.add('show'); });
        setTimeout(function () {
          t.classList.remove('show');
          setTimeout(function () { t.remove(); }, 240);
        }, 2600);
      }

      /* ---------- 表格渲染 ---------- */
      function bindings(user) {
        if (user.role === 'admin') return ['全部设备', '全部 ALAS 配置'];
        var devices = (user.deviceIds || []).map(function (id) {
          var device = deviceById(id);
          return device ? device.name : id;
        });
        var configs = user.configs.map(function (config) { return config.name || config.id; });
        return [devices.join('、') || '未授权设备', configs.join('、') || '未关联配置'];
      }
      function filteredUsers() {
        var q = state.q.trim().toLowerCase();
        var matches = USERS.filter(function (u) {
          if (state.role !== 'all' && u.role !== state.role) return false;
          return !q || [u.username,u.name,u.qq].concat(bindings(u)).some(function (value) {
            return value.toLowerCase().includes(q);
          });
        });
        function inScope(user, scope) {
          if (scope === 'unbound') return user.role !== 'admin' && !(user.deviceIds || []).length;
          return scope === 'all' || user.status === scope;
        }
        document.querySelectorAll('#users-status-filter [data-scope]').forEach(function (button) {
          button.setAttribute('aria-pressed', String(state.status === button.dataset.scope));
          button.querySelector('b').textContent = matches.filter(function (user) { return inScope(user, button.dataset.scope); }).length;
        });
        document.getElementById('users-reset').hidden = !q && state.role === 'all' && state.status === 'all';
        return matches.filter(function (user) { return inScope(user, state.status); });
      }
      function rowHtml(u) {
        var resources = bindings(u);
        return '<article class="user-row user-card" role="listitem" data-id="' + esc(u.id) + '">' +
          '<button class="user-card-main" type="button" data-act="details" aria-haspopup="dialog">' +
          '<span class="user-cell"><span class="user-avatar">' + esc(avatarLetter(u.name)) + '</span><span class="user-card-identity"><strong class="user-name">' + esc(u.username) + '</strong></span></span>' +
          '</button><span class="user-card-info"><span class="user-card-badges"><span class="role-chip ' + (u.role === 'admin' ? 'admin' : 'user') + '">' + (u.role === 'admin' ? '管理员' : '普通用户') + '</span><span class="status-chip ' + esc(u.status) + '"><span class="mini-dot"></span>' + esc(statusLabel(u.status)) + '</span>' + remainingChip(u) + '</span>' +
          '<span class="user-resources"><span><i data-lucide="smartphone"></i>设备</span><strong>' + esc(resources[0]) + '</strong><span><i data-lucide="bot"></i>ALAS</span><strong>' + esc(resources[1]) + '</strong></span>' +
          '</span><button class="user-edit-icon" type="button" data-act="edit" aria-haspopup="dialog" aria-label="编辑用户与权限" title="编辑用户与权限"><i data-lucide="pencil"></i></button></article>';
      }
      var detailUserId = null;
      function openUserDetails(u) {
        detailUserId = u.id;
        function facts(items) {
          return '<dl class="user-detail-grid">' + items.map(function (pair) {
            return '<div><dt>' + esc(pair[0]) + '</dt><dd' + (pair[0] === '密码提醒' ? ' id="user-password-reminder-state"' : '') + '>' + esc(pair[1]) + '</dd></div>';
          }).join('') + '</dl>';
        }
        var devices = u.role === 'admin' ? '全部设备' : (u.deviceIds || []).map(function (id) {
          var device = deviceById(id);
          return esc(device ? device.name : id);
        }).join('、') || '未授权设备';
        var configs = u.role === 'admin' ? '全部 ALAS 配置' : (u.configs || []).map(function (config) {
          return esc(config.name);
        }).join('、') || '未关联配置';
        document.getElementById('user-details-title').textContent = '用户详情 · ' + u.username;
        document.getElementById('user-details-body').innerHTML =
          '<section class="user-detail-block"><h4>账户</h4>' + facts([
            ['角色', u.role === 'admin' ? '管理员' : '普通用户'], ['状态', statusLabel(u.status)],
            ['到期时间', u.expiry || '长期有效'], ['密码提醒', u.mustChangePassword ? '强制修改密码' : (u.passwordReminderPending ? '待下次登录提醒' : '未设置')]
          ]) + '</section>' +
          '<section class="user-detail-block"><h4>登录</h4>' + facts([
            ['上次登录', formatLoginAt(u.lastLoginAt)], ['登录 IP', u.lastLoginIp || '—']
          ]) + '</section>' +
          '<section class="user-detail-block"><h4>设备与配置</h4><dl class="user-detail-associations">' +
            '<div><dt>设备权限</dt><dd>' + devices + '</dd></div>' +
            '<div><dt>ALAS 配置</dt><dd>' + configs + '</dd></div></dl></section>' +
          '<details class="user-detail-section" data-login-history><summary>登录记录<i data-lucide="chevron-down" aria-hidden="true"></i></summary><div class="user-detail-history" data-login-history-list role="status">展开后加载最近登录记录</div></details>' +
          '<p class="activity-scope-note">时间按浏览器本地时区显示。</p>';
        var remove = document.getElementById('user-details-delete');
        remove.disabled = u.role === 'admin';
        remove.title = u.role === 'admin' ? '管理员账号不可删除' : '删除用户';
        if (window.lucide) lucide.createIcons();
        openModal('modal-user-details');
      }
      function loadLoginHistory(section) {
        if (section.dataset.loaded || section.dataset.loading) return;
        var user = userById(detailUserId);
        if (!user) return;
        section.dataset.loading = 'true';
        var list = section.querySelector('[data-login-history-list]');
        list.textContent = '正在加载登录记录…';
        window.ScrcpyGateApi.request('/api/admin/logs', {
          query: { actor: user.username, action: 'login_success', limit: 20 }, force: true
        }).then(function (payload) {
          if (!section.isConnected || detailUserId === null || !section.open) return;
          var records = Array.isArray(payload.logs) ? payload.logs.slice().reverse() : [];
          list.innerHTML = records.length ? records.map(function (event) {
            return '<div class="user-login-item"><time>' + esc(formatLoginAt(event.ts)) + '</time><span>' + esc(event.source_ip || 'IP 未记录') + '</span></div>';
          }).join('') + (payload.page && payload.page.has_more ? '<p class="user-history-more">仅显示最近 20 条登录记录</p>' : '')
            : '<p class="user-history-empty">保留期内暂无登录记录</p>';
          list.removeAttribute('role');
          section.dataset.loaded = 'true';
        }).catch(function () {
          if (section.isConnected && detailUserId !== null) list.textContent = '登录记录加载失败，请收起后重试';
        }).finally(function () { delete section.dataset.loading; });
      }
      function renderPager(pages) {
        var pager = document.getElementById('users-pager');
        if (!pager) return;
        var html = '';
        html += '<button class="page-btn" type="button" data-page="prev"' + (state.page <= 1 ? ' disabled' : '') + ' title="上一页"><i data-lucide="chevron-left"></i></button>';
        for (var i = 1; i <= pages; i++) {
          html += '<button class="page-btn' + (i === state.page ? ' active' : '') + '" type="button" data-page="' + i + '">' + i + '</button>';
        }
        html += '<button class="page-btn" type="button" data-page="next"' + (state.page >= pages ? ' disabled' : '') + ' title="下一页"><i data-lucide="chevron-right"></i></button>';
        pager.innerHTML = html;
      }
      function render() {
        var list = filteredUsers();
        var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
        if (state.page > pages) { state.page = pages; }
        var start = (state.page - 1) * PAGE_SIZE;
        var pageUsers = list.slice(start, start + PAGE_SIZE);
        var tbody = document.getElementById('users-tbody');
        if (!tbody) return;
        var active = document.activeElement;
        var focusedRow = tbody.contains(active) && active.closest('.user-row');
        var focusedAction = focusedRow && active.getAttribute('data-act');
        var focusedId = focusedRow && focusedRow.getAttribute('data-id');
        var focusedIndex = focusedRow ? Array.prototype.indexOf.call(tbody.children, focusedRow) : -1;
        var html = '';
        pageUsers.forEach(function (u) { html += rowHtml(u); });
        tbody.innerHTML = html;
        tbody.setAttribute('aria-busy', 'false');
        if (pageUsers.length === 0) { tbody.insertAdjacentHTML('beforeend', EMPTY_ROW_HTML); }
        var count = document.getElementById('users-count');
        if (count) { count.textContent = '共 ' + list.length + ' 条 · 每页 ' + PAGE_SIZE + ' 条'; }
        var sub = document.getElementById('users-subtitle');
        if (sub) { sub.textContent = '共 ' + list.length + ' 人'; }
        renderPager(pages);
        if (window.lucide) { lucide.createIcons(); }
        // A save restores the opener before refreshing the table. Keep that
        // logical action focused when refresh replaces its DOM node.
        if (focusedAction && document.activeElement === document.body) {
          var rows = Array.prototype.slice.call(tbody.querySelectorAll('.user-row'));
          var row = rows.filter(function (item) { return item.getAttribute('data-id') === focusedId; })[0]
            || rows[Math.min(focusedIndex, rows.length - 1)];
          var target = row && Array.prototype.filter.call(row.querySelectorAll('[data-act]'), function (button) {
            return button.getAttribute('data-act') === focusedAction && !button.disabled;
          })[0];
          if (!target && row) target = row.querySelector('[data-act]:not([disabled])');
          if (!target) target = document.getElementById('add-user-btn');
          if (target) target.focus({ preventScroll: true });
        }
      }
      function clearFilters() {
        state.q = ''; state.role = 'all'; state.status = 'all'; state.page = 1;
        var s = document.getElementById('users-search'); if (s) { s.value = ''; }
        var r = document.getElementById('users-role-filter'); if (r) { r.value = 'all'; }
        render();
      }

      /* ---------- 弹窗通用 ---------- */
      function openModal(id) {
        window.ScrcpyGateUi.modal.open(id, {
          initialFocus: id === 'modal-add-user' ? '#add-username' : null
        });
      }
      function closeModal(id) { window.ScrcpyGateUi.modal.close(id); }
      function setError(name, msg) {
        var w = document.getElementById('f-' + name);
        var er = document.getElementById('er-' + name);
        if (w) { w.classList.toggle('has-error', !!msg); }
        if (er) { er.textContent = msg || ''; }
      }
      function clearErrors(form) {
        if (!form) return;
        form.querySelectorAll('.field.has-error').forEach(function (f) { f.classList.remove('has-error'); });
        form.querySelectorAll('.field-error').forEach(function (f) { f.textContent = ''; });
      }

      /* ---------- 永久有效（不设置到期时间） ---------- */
      /* 服务端用 expires_at=NULL 表示永久；表单原来强制要求日期，于是永久账号
         （含唯一的内置管理员）在界面上根本改不了，新增也无法建永久账号。 */
      function expiryIsPermanent(inputId) {
        var box = document.getElementById(inputId === 'add-expiry' ? 'add-permanent' : 'edit-permanent');
        return !!(box && box.checked);
      }
      function expiryValue(inputId) {
        return expiryIsPermanent(inputId) ? '' : document.getElementById(inputId).value;
      }
      function syncExpiryEditor(inputId) {
        var field = document.getElementById(inputId);
        var permanent = expiryIsPermanent(inputId);
        var editor = document.getElementById(inputId === 'add-expiry' ? 'f-add-expiry' : 'f-edit-expiry');
        if (field) field.disabled = permanent;
        if (editor) {
          editor.querySelectorAll('[data-expiry-days], .expiry-custom-add, .expiry-custom-input').forEach(function (node) {
            node.disabled = permanent;
          });
        }
        if (permanent) {
          setError(inputId, '');
          setExpiryDeltaHtml(inputId, expiryChip('', '永久有效', ''));
        } else {
          updateExpiryDelta(inputId);
        }
      }
      ['add-expiry', 'edit-expiry'].forEach(function (inputId) {
        var box = document.getElementById(inputId === 'add-expiry' ? 'add-permanent' : 'edit-permanent');
        if (box) box.addEventListener('change', function () { syncExpiryEditor(inputId); });
      });
      function parseExpiryInput(value) {
        var text = String(value || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
        var parts = text.split('-');
        var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        return isNaN(date.getTime()) ? null : date;
      }
      function setExpiryFromDays(inputId, days) {
        var input = document.getElementById(inputId);
        if (!input) return;
        /* backport: frontend repo — stack quick days on the current value */
        var date = parseExpiryInput(input.value) || new Date();
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() + Number(days || 0));
        var y = date.getFullYear();
        var m = String(date.getMonth() + 1).padStart(2, '0');
        var d = String(date.getDate()).padStart(2, '0');
        input.value = y + '-' + m + '-' + d;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        setError(inputId.replace('expiry', 'expiry'), '');
      }
      document.querySelectorAll('[data-expiry-days]').forEach(function (button) {
        button.addEventListener('click', function () {
          var inputId = button.closest('#f-add-expiry') ? 'add-expiry' : 'edit-expiry';
          setExpiryFromDays(inputId, button.getAttribute('data-expiry-days'));
        });
      });

      /* ---------- 到期时间差值提示（按月续费：在现有日期上叠加） ---------- */
      var editExpiryOriginal = '';
      function expiryDayIndex(value) {
        var date = parseExpiryInput(value);
        if (!date) return null;
        return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
      }
      function todayDayIndex() {
        var now = new Date();
        return Math.round(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
      }
      /* Apple Copy 胶囊：label（小号 muted）+ value（加粗 tabular-nums） */
      function expiryChip(label, value, tone) {
        return '<span class="expiry-delta-chip' + (tone ? ' is-' + tone : '') + '">'
          + (label ? '<span class="expiry-delta-chip-label">' + label + ' </span>' : '')
          + '<span class="expiry-delta-chip-value">' + value + '</span>'
          + '</span>';
      }
      /* 0 天读作「今天到期」，负数读作「已过期 N 天」 */
      function expiryStateChip(prefix, days, positiveTone) {
        if (days === 0) return expiryChip('', '今天到期', '');
        if (days < 0) return expiryChip('已过期', Math.abs(days) + ' 天', 'down');
        return expiryChip(prefix, days + ' 天', positiveTone);
      }
      function expiryDeltaChip(days) {
        if (days > 0) return expiryChip('增加', days + ' 天', 'up');
        return expiryChip('减少', Math.abs(days) + ' 天', 'down');
      }
      function setExpiryDeltaHtml(inputId, html) {
        var label = document.getElementById(inputId + '-delta');
        if (!label) return;
        label.innerHTML = html;
      }
      function updateExpiryDelta(inputId) {
        var input = document.getElementById(inputId);
        if (!input) return;
        var current = expiryDayIndex(input.value);
        if (current === null) { setExpiryDeltaHtml(inputId, ''); return; }
        var today = todayDayIndex();
        var remaining = current - today;
        if (inputId === 'add-expiry') {
          setExpiryDeltaHtml(inputId, expiryStateChip('剩余', remaining, ''));
          return;
        }
        var base = expiryDayIndex(editExpiryOriginal);
        if (base === null) {
          setExpiryDeltaHtml(inputId, expiryStateChip('剩余', remaining, ''));
          return;
        }
        var added = current - base;
        var baseRemaining = base - today;
        var html = expiryStateChip('剩余', baseRemaining, '');
        if (added !== 0) {
          html += '<span class="expiry-delta-op">' + (added > 0 ? '+' : '−') + '</span>';
          html += expiryDeltaChip(added);
          html += '<span class="expiry-delta-op">=</span>';
          html += expiryStateChip('总计', remaining, 'result');
        }
        setExpiryDeltaHtml(inputId, html);
      }
      ['add-expiry', 'edit-expiry'].forEach(function (inputId) {
        var input = document.getElementById(inputId);
        if (input) input.addEventListener('input', function () { updateExpiryDelta(inputId); });
      });
      document.querySelectorAll('.expiry-custom-add').forEach(function (button) {
        var field = button.closest('.field');
        var box = field ? field.querySelector('.expiry-custom-input') : null;
        var dateInput = field ? field.querySelector('input[type="date"]') : null;
        function applyCustomDays() {
          if (!box || !dateInput) return;
          var days = parseInt(box.value, 10);
          if (!isFinite(days) || days <= 0) { box.focus(); return; }
          setExpiryFromDays(dateInput.id, Math.min(days, 9999));
          box.value = '';
        }
        button.addEventListener('click', applyCustomDays);
        if (box) box.addEventListener('keydown', function (event) {
          if (event.key === 'Enter') { event.preventDefault(); applyCustomDays(); }
        });
      });

      // 与管理员手动匹配共用地址规则，仅在首次选择时读取配对表。
      var ALAS_MATCH = { byConfig: {}, byDevice: {}, loadedAt: 0, loading: null, ok: true };
      // Reuse one lookup across both dialogs for one minute.
      function loadAlasMatches() {
        var now = Date.now();
        if (ALAS_MATCH.loadedAt && now - ALAS_MATCH.loadedAt < 60000) return Promise.resolve(ALAS_MATCH);
        if (ALAS_MATCH.loading) return ALAS_MATCH.loading;
        ALAS_MATCH.loading = window.ScrcpyGateApi.configured('alas.configMatches').then(function (payload) {
          var data = payload && payload.data && typeof payload.data === 'object' ? payload.data : (payload || {});
          var byConfig = {}, byDevice = {};
          (data.matches || []).forEach(function (item) {
            if (!item || item.state !== 'matched' || !item.device_id) return;
            var configName = String(item.config_name || '');
            var deviceId = String(item.device_id || '');
            if (!configName || !deviceId) return;
            byConfig[configName] = deviceId;
            if (!byDevice[deviceId]) byDevice[deviceId] = [];
            byDevice[deviceId].push(configName);
          });
          ALAS_MATCH = { byConfig: byConfig, byDevice: byDevice, loadedAt: Date.now(), loading: null, ok: data.ok !== false };
          return ALAS_MATCH;
        }).catch(function () {
          ALAS_MATCH = { byConfig: {}, byDevice: {}, loadedAt: Date.now(), loading: null, ok: false };
          return ALAS_MATCH;
        });
        return ALAS_MATCH.loading;
      }
      function matchedConfigForDevice(deviceId) {
        var list = ALAS_MATCH.byDevice[String(deviceId)] || [];
        return list[0] || '';
      }
      function matchedDeviceForConfig(configName) {
        return ALAS_MATCH.byConfig[String(configName)] || '';
      }
      function alasSelectValue(prefix, kind) {
        var node = document.getElementById(prefix + '-alas-' + kind);
        return node ? String(node.value || '') : '';
      }
      function syncAlasSummary(prefix) {
        var summary = document.getElementById(prefix + '-alas-summary');
        if (!summary) return;
        var configName = alasSelectValue(prefix, 'config');
        var deviceId = alasSelectValue(prefix, 'device');
        if (configName && deviceId) {
          var device = deviceById(deviceId);
          summary.textContent = '已配对 · ' + (device ? device.name : deviceId);
        } else if (configName) {
          summary.textContent = '待选设备';
        } else if (deviceId) {
          summary.textContent = '待选配置';
        } else {
          summary.textContent = '未关联';
        }
      }
      /* 新增用户：把设备权限列表里勾中的设备也补进 ALAS 那台设备的观看权限，
         否则「允许运行 ALAS + 必须能观看该设备」这条约束会在保存时失败。 */
      function ensureAddDeviceGranted(deviceId) {
        if (!deviceId) return;
        var permission = addPermissionState.devices[deviceId] || { canView: false, canControl: false };
        if (permission.canView) return;
        permission.canView = true;
        addPermissionState.devices[deviceId] = permission;
        renderAddDevicePermissions();
      }
      function ensureEditDeviceGranted(user, deviceId) {
        if (!user || !deviceId) return Promise.resolve(true);
        var rows = user.devicePermissions || [];
        for (var i = 0; i < rows.length; i++) {
          if (rows[i].deviceId === deviceId) return Promise.resolve(true);
        }
        return window.ScrcpyGateApi.configured('devices.permissions.update', {
          method: 'PUT',
          body: { username: user.username, deviceId: deviceId, enabled: true, canView: true, canControl: false }
        }).then(function () { return true; }).catch(function () { return false; });
      }
      var pairing = { add: null, edit: null };
      // Reset on open and discard late results after a manual selection or a different user.
      async function autoPairAlas(prefix, source, checkedDevice) {
        syncAlasSummary(prefix);
        if (pairing[prefix] !== null) {
          pairing[prefix] = false;
          return;
        }
        var config = document.getElementById(prefix + '-alas-config');
        var device = document.getElementById(prefix + '-alas-device');
        var fromDevice = source === 'device';
        var value = checkedDevice || (fromDevice ? device : config).value;
        if (!value || !ALAS_POOL.length || !DEVICE_POOL.length) return;
        var request = {};
        pairing[prefix] = request;
        await loadAlasMatches();
        if (pairing[prefix] !== request) return;
        var matched = fromDevice ? matchedConfigForDevice(value) : matchedDeviceForConfig(value);
        if (checkedDevice && (!matched || !addPermissionState.devices[value]?.canView)) {
          pairing[prefix] = null;
          return;
        }
        pairing[prefix] = false;
        var target = fromDevice ? config : device;
        if (!matched || !Array.from(target.options).some(option => option.value === matched)) return;
        target.value = matched;
        if (checkedDevice) device.value = checkedDevice;
        if (prefix === 'add') ensureAddDeviceGranted(device.value);
        syncAlasSummary(prefix);
        showToast(fromDevice ? '已按设备地址自动带出 ALAS 配置「' + matched + '」' : '已按 ALAS 配置里的 ADB 地址自动带出设备', 'info');
      }

      /* ---------- 新增用户 ---------- */
      var addPermissionState = { devices: {} };
      function selectedInitialDevicePermissions() {
        return Object.keys(addPermissionState.devices).map(function (deviceId) {
          var permission = addPermissionState.devices[deviceId];
          return { deviceId: deviceId, canView: !!permission.canView, canControl: !!permission.canControl };
        }).filter(function (permission) { return permission.canView; });
      }
      function updateAddAlasOptions() {
        var configSelect = document.getElementById('add-alas-config');
        var deviceSelect = document.getElementById('add-alas-device');
        var previousConfig = configSelect.value;
        var previousDevice = deviceSelect.value;
        configSelect.innerHTML = '<option value="">不关联</option>' + ALAS_POOL.map(function (config) {
          return '<option value="' + esc(config.id) + '">' + esc(config.name) + '</option>';
        }).join('');
        if (ALAS_POOL.some(function (config) { return config.id === previousConfig; })) configSelect.value = previousConfig;
        // 设备下拉列**全部设备**（不再只列已授权设备）：选中设备会同时补上观看权限，
        // 这样「选设备自动带出 ALAS 配置」才能在新增流程里用起来。
        deviceSelect.innerHTML = DEVICE_POOL.length
          ? '<option value="">选择设备</option>' + DEVICE_POOL.map(function (device) {
            return '<option value="' + esc(device.id) + '">' + esc(device.name) + '</option>';
          }).join('')
          : '<option value="">系统暂无设备</option>';
        deviceSelect.disabled = !DEVICE_POOL.length;
        if (DEVICE_POOL.some(function (device) { return device.id === previousDevice; })) deviceSelect.value = previousDevice;
        syncAlasSummary('add');
      }
      function syncAddDeviceRow(row) {
        var deviceId = row.getAttribute('data-add-device');
        var permission = addPermissionState.devices[deviceId];
        var view = row.querySelector('[data-add-view]');
        var control = row.querySelector('[data-add-control]');
        permission.canView = !!view.checked;
        if (!permission.canView) control.checked = false;
        control.disabled = !permission.canView;
        permission.canControl = permission.canView && !!control.checked;
        row.classList.toggle('is-selected', permission.canView);
        row.querySelector('[data-add-device-status]').textContent = permission.canControl ? '观看与控制' : permission.canView ? '仅观看' : '未授权';
        document.getElementById('add-device-count').textContent = '已选择 ' + selectedInitialDevicePermissions().length + ' 台';
        updateAddAlasOptions();
        if (permission.canView && pairing.add === null && !alasSelectValue('add', 'config')) {
          autoPairAlas('add', 'device', deviceId);
        }
      }
      function renderAddDevicePermissions() {
        var list = document.getElementById('add-device-list');
        list.innerHTML = DEVICE_POOL.length ? DEVICE_POOL.map(function (device) {
          var permission = addPermissionState.devices[device.id] || { canView: false, canControl: false };
          return '<div class="add-device-row' + (permission.canView ? ' is-selected' : '') + '" data-add-device="' + esc(device.id) + '">'
            + '<span class="perm-item-glyph"><i data-lucide="smartphone"></i></span>'
            + '<div class="add-device-copy"><strong>' + esc(device.name) + '</strong><small data-add-device-status>' + (permission.canControl ? '观看与控制' : permission.canView ? '仅观看' : '未授权') + '</small></div>'
            + '<div class="permission-switches">'
            + '<label class="permission-switch"><span>观看</span><input type="checkbox" class="sg-switch-input" data-add-view ' + (permission.canView ? 'checked' : '') + '></label>'
            + '<label class="permission-switch dependent"><span>控制</span><input type="checkbox" class="sg-switch-input" data-add-control ' + (permission.canControl ? 'checked' : '') + (!permission.canView ? ' disabled' : '') + '></label>'
            + '</div></div>';
        }).join('') : '<div class="add-permission-empty">系统暂无设备，可以先创建用户，稍后再添加权限。</div>';
        list.querySelectorAll('[data-add-view],[data-add-control]').forEach(function (input) {
          input.addEventListener('change', function () { syncAddDeviceRow(input.closest('[data-add-device]')); });
        });
        document.getElementById('add-device-count').textContent = '已选择 ' + selectedInitialDevicePermissions().length + ' 台';
        if (window.lucide) lucide.createIcons();
      }
      function updateAddPermissionRole() {
        var admin = document.getElementById('add-role').value === 'admin';
        document.getElementById('add-admin-permissions').hidden = !admin;
        document.getElementById('add-user-permissions').hidden = admin;
      }
      function resetAddPermissions() {
        addPermissionState.devices = {};
        pairing.add = null;
        DEVICE_POOL.forEach(function (device) { addPermissionState.devices[device.id] = { canView: false, canControl: false }; });
        document.getElementById('add-alas-config').value = '';
        document.getElementById('add-alas-device').value = '';
        document.getElementById('add-alas-details').open = true;
        document.getElementById('er-add-permissions').textContent = '';
        document.getElementById('er-add-permissions').style.display = 'none';
        renderAddDevicePermissions();
        updateAddAlasOptions();
        updateAddPermissionRole();
      }
      function saveInitialUserPermissions(username, devicePermissions, alasRelation) {
        var report = { failed: 0 };
        var deviceTasks = devicePermissions.map(function (permission) {
          return window.ScrcpyGateApi.configured('devices.permissions.update', { method: 'PUT', body: {
            username: username, deviceId: permission.deviceId, enabled: true,
            canView: true, canControl: permission.canControl
          }});
        });
        return Promise.allSettled(deviceTasks).then(function (results) {
          results.forEach(function (result) { if (result.status === 'rejected') report.failed++; });
          if (!alasRelation.configId) return report;
          var deviceIndex = devicePermissions.findIndex(function (permission) { return permission.deviceId === alasRelation.deviceId; });
          if (deviceIndex < 0 || results[deviceIndex].status === 'rejected') {
            report.failed++;
            return report;
          }
          return window.ScrcpyGateApi.configured('alas.relations.create', { method: 'POST', body: {
            userId: username, configId: alasRelation.configId, deviceId: alasRelation.deviceId,
            canRun: true, canEdit: true, isDefault: true, grantView: false
          }}).then(function (result) {
            if (result.push_setup && (result.push_setup.status === 'error' || result.push_setup.reason === 'manual_config_preserved')) {
              report.pushWarning = result.push_setup.reason === 'manual_config_preserved' ? '已有手工 ALAS 推送设置，未覆盖' : 'ALAS 推送未写入，请检查配置状态';
            }
          }).catch(function () { report.failed++; }).then(function () { return report; });
        });
      }
      function openAddModal() {
        var f = document.getElementById('add-form');
        if (f) { f.reset(); clearErrors(f); }
        syncExpiryEditor('add-expiry');
        resetAddPermissions();
        var alasVisibleBox = document.getElementById('add-alas-visible');
        if (alasVisibleBox) { alasVisibleBox.checked = true; }
        syncAlasVisibleLabel('add');
        openModal('modal-add-user');
      }
      function syncAlasVisibleLabel(prefix) {
        var box = document.getElementById(prefix + '-alas-visible');
        var label = document.getElementById(prefix + '-alas-visible-label');
        if (box && label) { label.textContent = box.checked ? '显示' : '隐藏'; }
      }
      function submitAdd() {
        var uName = document.getElementById('add-username').value.trim();
        var uPass = document.getElementById('add-password').value;
        var qq = document.getElementById('add-qq').value.trim();
        var uRole = document.getElementById('add-role').value;
        var uExpiry = expiryValue('add-expiry');
        var permanent = expiryIsPermanent('add-expiry');
        var devicePermissions = uRole === 'admin' ? [] : selectedInitialDevicePermissions();
        var alasRelation = uRole === 'admin' ? { configId: '', deviceId: '' } : {
          configId: document.getElementById('add-alas-config').value,
          deviceId: document.getElementById('add-alas-device').value
        };
        // ALAS 必须绑定到该用户可观看的设备：配对带出来的设备若还没勾选，这里补上观看权限。
        if (alasRelation.deviceId && !devicePermissions.some(function (item) { return item.deviceId === alasRelation.deviceId; })) {
          devicePermissions.push({ deviceId: alasRelation.deviceId, canView: true, canControl: false });
        }
        var ok = true;
        setError('add-username', uName ? '' : '请输入用户名');
        if (uName) {
          var dup = USERS.some(function (x) { return x.username.toLowerCase() === uName.toLowerCase(); });
          if (dup) { setError('add-username', '该用户名已存在'); ok = false; }
        }
        setError('add-password', uPass ? (uPass.length >= 12 ? '' : '密码至少 12 位') : '请输入初始密码');
        setError('add-qq', !qq || /^[0-9]{5,15}$/.test(qq) ? '' : '请输入 5–15 位 QQ 号');
        setError('add-expiry', uExpiry || permanent ? '' : '请选择到期时间或勾选「永久有效」');
        var permissionError = '';
        if (!!alasRelation.configId !== !!alasRelation.deviceId) permissionError = alasRelation.configId ? '请选择 ALAS 关联设备' : '请选择 ALAS 配置';
        document.getElementById('er-add-permissions').textContent = permissionError;
        document.getElementById('er-add-permissions').style.display = permissionError ? 'block' : 'none';
        if (!uName || !uPass || (!uExpiry && !permanent) || uPass.length < 12) { ok = false; }
        if (qq && !/^[0-9]{5,15}$/.test(qq)) ok = false;
        if (permissionError) { ok = false; document.getElementById('add-alas-details').open = true; }
        if (!ok) { showToast('保存失败，请检查表单填写', 'error'); return; }
        var btn = document.getElementById('add-save'); btn.disabled = true;
        var accountCreated = false;
        window.ScrcpyGateApi.configured('users.create', { method: 'POST', body: { username: uName, password: uPass, qq: qq, role: uRole, expiry: uExpiry, forcePasswordChange: document.getElementById('add-force').checked, alasVisible: document.getElementById('add-alas-visible').checked } }).then(function () {
          accountCreated = true;
          return saveInitialUserPermissions(uName, devicePermissions, alasRelation);
        }).then(function (report) {
          closeModal('modal-add-user');
          return loadUsers().then(function () { return report; });
        }).then(function (report) {
          showToast(report.failed ? '用户已创建，' + report.failed + ' 项初始权限未保存，请在权限管理中重试' : (report.pushWarning || '用户及初始权限已创建'), report.failed || report.pushWarning ? 'info' : 'success');
        }).catch(function (error) {
          showToast(accountCreated ? '用户已创建，但初始权限保存失败：' + apiError(error) : apiError(error), accountCreated ? 'info' : 'error');
          if (accountCreated) loadUsers().catch(function () {});
        }).finally(function () { btn.disabled = false; });
      }

      /* ---------- 编辑用户 ---------- */
      var editTarget = null;
      function populateEditAlas(u) {
        var configSelect = document.getElementById('edit-alas-config');
        var deviceSelect = document.getElementById('edit-alas-device');
        if (!configSelect || !deviceSelect) return;
        var bound = (u.configs || [])[0] || null;
        var currentConfig = bound ? String(bound.id || '') : '';
        var currentDevice = bound ? String(bound.deviceId || '') : '';
        configSelect.innerHTML = '<option value="">不关联</option>' + ALAS_POOL.map(function (config) {
          return '<option value="' + esc(config.id) + '">' + esc(config.name) + '</option>';
        }).join('');
        // 已绑定但不在 ALAS 目录里的配置（ALAS 暂时不可达）也要能回读。
        if (currentConfig && !ALAS_POOL.some(function (config) { return config.id === currentConfig; })) {
          configSelect.innerHTML += '<option value="' + esc(currentConfig) + '">' + esc(currentConfig) + '（目录外）</option>';
        }
        configSelect.value = currentConfig;
        var deviceOptions = DEVICE_POOL.slice();
        if (currentDevice && !deviceOptions.some(function (device) { return device.id === currentDevice; })) {
          var boundDevice = deviceById(currentDevice);
          deviceOptions.push({ id: currentDevice, name: boundDevice ? boundDevice.name : currentDevice });
        }
        deviceSelect.innerHTML = '<option value="">选择设备</option>' + deviceOptions.map(function (device) {
          return '<option value="' + esc(device.id) + '">' + esc(device.name) + '</option>';
        }).join('');
        deviceSelect.disabled = !deviceOptions.length;
        deviceSelect.value = currentDevice;
        pairing.edit = null;
        var error = document.getElementById('er-edit-permissions');
        if (error) { error.textContent = ''; error.style.display = 'none'; }
        var details = document.getElementById('edit-alas-details');
        if (details) details.open = !!currentConfig;
        syncAlasSummary('edit');
      }
      function editAlasRelationFromForm() {
        return {
          configId: alasSelectValue('edit', 'config'),
          deviceId: alasSelectValue('edit', 'device')
        };
      }
      // 编辑用户时同步 ALAS 关联：没有就建、已有就按当前设备/权限更新（权限固定为全部）。
      function saveEditedAlasRelation(user, relation) {
        if (!relation.configId || !relation.deviceId) return Promise.resolve({ skipped: true });
        if (user.configs.some(function (config) { return config.id === relation.configId && config.deviceId === relation.deviceId; })) return Promise.resolve({ skipped: true });
        var owned = (user.configIds || []).indexOf(relation.configId) >= 0;
        var isDefault = !(user.configIds || []).length;
        return ensureEditDeviceGranted(user, relation.deviceId).then(function () {
          var options = {
            method: owned ? 'PATCH' : 'POST',
            body: {
              userId: user.username,
              configId: relation.configId,
              deviceId: relation.deviceId,
              canRun: true,
              canEdit: true,
              isDefault: isDefault,
              grantView: false,
              // 设备换了一台就是「移动」：这里是管理员在弹窗里的显式选择，直接带上确认。
              confirmMove: true
            }
          };
          if (owned) options.params = { id: user.username + ':' + relation.configId };
          return window.ScrcpyGateApi.configured(owned ? 'alas.relations.update' : 'alas.relations.create', options);
        });
      }
      function openEditModal(u) {
        editTarget = u;
        initializePermissions(u);
        renderPermDevices();
        renderPermConfigs();
        document.getElementById('edit-username').textContent = u.username;
        document.getElementById('edit-qq').value = u.qq || '';
        document.getElementById('edit-role').value = u.role;
        document.getElementById('edit-expiry').value = u.expiry;
        editExpiryOriginal = u.expiry || '';
        var permanentBox = document.getElementById('edit-permanent');
        if (permanentBox) permanentBox.checked = u.expirationState === 'permanent' || !u.expiry;
        syncExpiryEditor('edit-expiry');
        document.getElementById('edit-enabled').checked = u.enabled !== false;
        document.getElementById('edit-enabled-label').textContent = u.enabled === false ? '已停用' : '已启用';
        var editAlasVisible = document.getElementById('edit-alas-visible');
        if (editAlasVisible) { editAlasVisible.checked = u.alasVisible !== false; }
        syncAlasVisibleLabel('edit');
        populateEditAlas(u);
        updateRoleHint();
        clearErrors(document.getElementById('edit-form'));
        openModal('modal-edit-user');
      }
      function updateRoleHint() {
        var isAdmin = document.getElementById('edit-role').value === 'admin';
        ['perm-devices', 'perm-configs', 'edit-alas-details'].forEach(function (id) {
          var element = document.getElementById(id);
          (element.closest('.perm-section') || element).hidden = isAdmin;
        });
        var hint = document.getElementById('edit-role-hint');
        if (hint) { hint.style.display = isAdmin ? 'flex' : 'none'; }
      }
      function submitEdit() {
        var u = editTarget;
        if (!u) return;
        if (document.getElementById('edit-save').disabled) return;
        if (perm.batchSnapshot) exitBatch(true);
        var r = document.getElementById('edit-role').value;
        var e = expiryValue('edit-expiry');
        var permanent = expiryIsPermanent('edit-expiry');
        var enabled = document.getElementById('edit-enabled').checked;
        var qq = document.getElementById('edit-qq').value.trim();
        var alasRelation = r === 'admin' ? { configId: '', deviceId: '' } : editAlasRelationFromForm();
        var originalRelation = u.configs[0];
        if (r !== 'admin' && u.role !== 'admin' && u.configs.some(function (config) {
          return perm.configIds.has(config.id) && perm.devSnapshot.has(config.deviceId) && !perm.deviceIds.has(config.deviceId);
        })) {
          document.getElementById('perm-configs').scrollIntoView({block:'center'});
          showToast(document.documentElement.lang.startsWith('en') ? 'Remove the linked ALAS permission before revoking device access.' : '请先移除该设备关联的 ALAS 配置权限，再保存。', 'error');
          return;
        }
        if (!alasRelation.configId || (originalRelation && originalRelation.id === alasRelation.configId && originalRelation.deviceId === alasRelation.deviceId)) {
          alasRelation = { configId: '', deviceId: '' };
        }
        var ok = true;
        setError('edit-expiry', e || permanent ? '' : '请选择到期时间或勾选「永久有效」');
        setError('edit-qq', !qq || /^[0-9]{5,15}$/.test(qq) ? '' : '请输入 5–15 位 QQ 号');
        if (qq && !/^[0-9]{5,15}$/.test(qq)) ok = false;
        if (!e && !permanent) { ok = false; }
        var permissionError = '';
        if (!!alasRelation.configId !== !!alasRelation.deviceId) {
          permissionError = alasRelation.configId ? '请选择 ALAS 关联设备' : '请选择 ALAS 配置';
        }
        var permErrorNode = document.getElementById('er-edit-permissions');
        if (permErrorNode) {
          permErrorNode.textContent = permissionError;
          permErrorNode.style.display = permissionError ? 'block' : 'none';
        }
        if (permissionError) { ok = false; var details = document.getElementById('edit-alas-details'); if (details) details.open = true; }
        if (!ok) { showToast('保存失败，请检查表单填写', 'error'); return; }
        if (u.enabled !== false && !enabled) {
          var warning = document.documentElement.lang.startsWith('en') ? 'Disable account ' + u.username + '?' : '确认停用账户「' + u.username + '」？';
          if (!window.confirm(warning)) return;
        }
        var grants = r !== 'admin' && u.role !== 'admin' ? permissionSnapshot() : null;
        var btn = document.getElementById('edit-save'); btn.disabled = true;
        window.ScrcpyGateApi.configured('users.update', { params: { id: u.id }, method: 'PUT', body: { role: r, qq: qq, expiry: e, enabled: enabled, alasVisible: document.getElementById('edit-alas-visible').checked } }).then(function (updated) {
          var permissionWrite = grants && grants.changed ? writePermissions(u, grants) : Promise.resolve();
          return permissionWrite.then(function (permissions) {
            var current = grants ? Object.assign({}, u, {
              deviceIds: grants.devicePermissions.map(function (entry) { return entry.deviceId; }), configIds: grants.configIds,
              configs: u.configs.filter(function (config) { return grants.configIds.includes(config.id); })
            }) : u;
            return saveEditedAlasRelation(current, alasRelation).then(function (relation) {
              var warning = permissions && (permissions.push_cleanup || permissions.push_setup);
              if (warning && (warning.status === 'error' || warning.reason === 'manual_config_preserved')) relation.push_setup = warning;
              return relation;
            });
          }).then(function (relation) {
            var accountPush = updated && updated.push_setup;
            if (accountPush && (accountPush.status === 'error' || accountPush.reason === 'manual_config_preserved')) {
              relation.push_setup = accountPush;
            } else {
              relation.push_setup = relation.push_setup || accountPush;
            }
            return relation;
          });
        }).then(function (report) {
          closeModal('modal-edit-user');
          return loadUsers().then(function () { return report; });
        }).then(function (report) {
          var pushSetup = report && report.push_setup;
          var warning = pushSetup && (pushSetup.status === 'error' || pushSetup.reason === 'manual_config_preserved');
          var warningText = !qq ? '用户信息已更新；请停用 ALAS 后检查旧收件人是否已移除' : '用户信息已更新，ALAS 推送未自动写入';
          showToast(warning ? warningText : (report && report.skipped ? '用户信息已更新' : '用户信息与 ALAS 关联已更新'), warning ? 'info' : 'success');
        }).catch(function (error) { showToast(apiError(error), 'error'); }).finally(function () { btn.disabled = false; });
      }

      /* ---------- 删除用户 ---------- */
      var delTarget = null;
      function openDeleteModal(u) {
        delTarget = u;
        document.getElementById('del-admin-password').value='';
        document.getElementById('del-user-name').textContent = u.name + '（@' + u.username + '）';
        openModal('modal-delete-user');
      }
      function confirmDelete() {
        var u = delTarget;
        if (!u) return;
        var password=document.getElementById('del-admin-password');
        if(!password.value){ password.focus(); return; }
        var current=password.value;
        password.value='';
        var btn = document.getElementById('del-confirm'); btn.disabled = true;
        window.ScrcpyGateApi.configured('users.delete', { params: { id: u.id }, method: 'DELETE', body:{current_password:current} }).then(function (result) {
          closeModal('modal-delete-user'); return loadUsers().then(function () { return result; });
        }).then(function (result) {
          var cleanup = result && result.push_cleanup;
          var warning = cleanup && (cleanup.status === 'error' || cleanup.reason === 'manual_config_preserved');
          showToast(warning ? '用户已删除；ALAS 推送配置需检查或停用后重试' : '用户已删除', warning ? 'info' : 'success');
        }).catch(function (error) { showToast(apiError(error), 'error'); }).finally(function () { btn.disabled = false; });
      }

      /* ---------- 重置密码 ---------- */
      function openResetModal(u) {
        var f = document.getElementById('reset-form');
        if (f) { f.reset(); clearErrors(f); }
        document.getElementById('reset-form').setAttribute('data-username', u.username);
        openModal('modal-reset-password');
      }
      function submitReset() {
        var p = document.getElementById('reset-password').value;
        if (!p) { setError('reset-password', '请输入新密码'); showToast('保存失败，请检查表单填写', 'error'); return; }
        if (p.length < 12) { setError('reset-password', '密码至少 12 位'); showToast('保存失败，请检查表单填写', 'error'); return; }
        var password=document.getElementById('reset-admin-password');
        if(!password.value){password.focus();return;}
        var current=password.value;
        password.value='';
        var force = document.getElementById('reset-force').checked;
        var uname = document.getElementById('reset-form').getAttribute('data-username') || '';
        var target = USERS.filter(function (u) { return u.username === uname; })[0];
        var btn = document.getElementById('reset-save'); btn.disabled = true;
        window.ScrcpyGateApi.configured('users.reset-password', { params: { id: target && target.id }, method: 'POST', body: { password: p, current_password: current, forcePasswordChange: force } }).then(function () { closeModal('modal-reset-password'); showToast('密码已重置', 'success'); }).catch(function (error) { showToast(apiError(error), 'error'); }).finally(function () { btn.disabled = false; });
      }

      /* ---------- Permissions in the user editor ---------- */
      var perm = {};
      function initializePermissions(u) {
        perm.batchSnapshot = null;
        if (u.role === 'admin') {
          perm.deviceIds = null; perm.controlIds = null; perm.configIds = null;
          perm.devSnapshot = null; perm.controlSnapshot = null; perm.cfgSnapshot = null;
        } else {
          perm.deviceIds = new Set(u.deviceIds || []);
          perm.controlIds = new Set((u.devicePermissions || []).filter(function (permission) { return permission.canControl; }).map(function (permission) { return permission.deviceId; }));
          perm.configIds = new Set(u.configIds || []);
          perm.devSnapshot = new Set(u.deviceIds || []);
          perm.controlSnapshot = new Set(perm.controlIds);
          perm.cfgSnapshot = new Set(u.configIds || []);
        }
      }
      function renderPermDevices() {
        var u = editTarget;
        var actions = document.getElementById('perm-device-actions');
        var batchBar = document.getElementById('perm-device-batch');
        var box = document.getElementById('perm-devices');
        var count = document.getElementById('perm-device-count');
        batchBar.hidden = !perm.batchSnapshot;
        if (u.role === 'admin') {
          if (actions) { actions.innerHTML = ''; }
          if (batchBar) { batchBar.innerHTML = ''; }
          box.innerHTML = '<div class="perm-note"><i data-lucide="shield"></i><span>管理员拥有全部设备权限，无需单独授权。</span></div>';
          count.textContent = '全部';
          if (window.lucide) { lucide.createIcons(); }
          return;
        }
        count.textContent = perm.deviceIds.size;
        if (perm.batchSnapshot) {
          if (actions) { actions.innerHTML = ''; }
          batchBar.innerHTML = '<span>批量选择已授权设备</span><button class="batch-btn" type="button" id="batch-all">全选</button><button class="batch-btn" type="button" id="batch-invert">反选</button><button class="batch-btn apply" type="button" id="batch-apply">应用批量设置</button><button class="batch-btn" type="button" id="batch-cancel">取消</button>';
        } else {
          actions.innerHTML = '<button class="row-btn neutral" type="button" id="perm-batch-btn" title="批量设置已授权设备"><i data-lucide="check-square"></i>批量设置</button><button class="btn-primary" type="button" id="perm-add-device"><i data-lucide="plus"></i>添加设备权限</button>';
          batchBar.innerHTML = '';
        }
        var html = '';
        var ids = Array.from(perm.batchSnapshot || perm.deviceIds);
        if (!ids.length) { html += '<div class="perm-empty">该用户暂未绑定设备</div>'; }
        ids.forEach(function (id) {
          var d = deviceById(id);
          if (!d) return;
          var st = catalogStatusChip(d.status, false, d.connectionLabel);
          var permissions = perm.batchSnapshot ? '' : '<div class="perm-item-permissions">'
            + '<label class="permission-switch"><span>观看</span><input type="checkbox" class="sg-switch-input" data-perm-view="' + esc(d.id) + '" checked></label>'
            + '<label class="permission-switch dependent"><span>控制</span><input type="checkbox" class="sg-switch-input" data-perm-control="' + esc(d.id) + '"' + (perm.controlIds.has(d.id) ? ' checked' : '') + '></label>'
            + '</div>';
          var action = perm.batchSnapshot
            ? '<input class="perm-item-check" type="checkbox" aria-label="' + esc(d.name) + '" data-batch-dev="' + esc(d.id) + '"' + (perm.deviceIds.has(d.id) ? ' checked' : '') + '>'
            : '<button class="perm-item-remove" type="button" data-remove-dev="' + esc(d.id) + '" title="移除设备权限"><i data-lucide="x"></i>移除</button>';
          html += '<div class="perm-item"><span class="perm-item-glyph"><i data-lucide="smartphone"></i></span><div class="perm-item-copy"><span class="perm-item-name">' + esc(d.name) + '</span><span class="perm-item-sub">' + (perm.controlIds.has(d.id) ? '观看与控制' : '仅观看') + '</span></div>' + st + permissions + action + '</div>';
        });
        box.innerHTML = html;
        if (window.lucide) { lucide.createIcons(); }
      }
      function renderPermConfigs() {
        var u = editTarget;
        var actions = document.getElementById('perm-cfg-actions');
        var box = document.getElementById('perm-configs');
        var count = document.getElementById('perm-cfg-count');
        if (u.role === 'admin') {
          if (actions) { actions.innerHTML = ''; }
          box.innerHTML = '<div class="perm-note"><i data-lucide="shield"></i><span>管理员拥有全部 ALAS 配置权限，无需单独授权。</span></div>';
          count.textContent = '全部';
          if (window.lucide) { lucide.createIcons(); }
          return;
        }
        count.textContent = perm.configIds.size;
        actions.innerHTML = '<button class="btn-primary" type="button" id="perm-add-config"><i data-lucide="plus"></i>添加 ALAS 配置权限</button>';
        var html = '';
        var ids = Array.from(perm.configIds);
        if (!ids.length) { html += '<div class="perm-empty">该用户暂未关联 ALAS 配置</div>'; }
        ids.forEach(function (id) {
          var c = configById(id);
          if (!c) return;
          var st = catalogStatusChip(c.status, true);
          html += '<div class="perm-item"><span class="perm-item-glyph"><i data-lucide="bot"></i></span><div class="perm-item-copy"><span class="perm-item-name">' + esc(c.name) + '</span><span class="perm-item-sub">ALAS 配置</span></div>' + st + '<button class="perm-item-remove" type="button" data-remove-cfg="' + esc(c.id) + '" title="移除配置权限"><i data-lucide="x"></i>移除</button></div>';
        });
        box.innerHTML = html;
        if (window.lucide) { lucide.createIcons(); }
      }
      function removeDevice(id) {
        if (perm.deviceIds.has(id)) {
          perm.deviceIds.delete(id);
          perm.controlIds.delete(id);
        }
        renderPermDevices();
      }
      function setDeviceControl(id, enabled) {
        if (!perm.deviceIds.has(id)) return;
        if (enabled) perm.controlIds.add(id); else perm.controlIds.delete(id);
        renderPermDevices();
      }
      function removeConfig(id) {
        if (perm.configIds.has(id)) {
          perm.configIds.delete(id);
          if (alasSelectValue('edit', 'config') === id) {
            document.getElementById('edit-alas-config').value = '';
            document.getElementById('edit-alas-device').value = '';
            syncAlasSummary('edit');
          }
        }
        renderPermConfigs();
      }
      function enterBatch() {
        perm.batchSnapshot = new Set(perm.deviceIds);
        renderPermDevices();
      }
      function exitBatch(apply) {
        if (!perm.batchSnapshot) return;
        if (apply) {
          perm.controlIds.forEach(function (id) { if (!perm.deviceIds.has(id)) perm.controlIds.delete(id); });
        } else {
          perm.deviceIds = perm.batchSnapshot;
        }
        perm.batchSnapshot = null;
        renderPermDevices();
      }
      function batchSelectAll() { perm.deviceIds = new Set(perm.batchSnapshot); renderPermDevices(); }
      function batchInvert() {
        var next = new Set();
        perm.batchSnapshot.forEach(function (id) { if (!perm.deviceIds.has(id)) { next.add(id); } });
        perm.deviceIds = next;
        renderPermDevices();
      }
      function syncPicker(list, buttonId) {
        function update() { document.getElementById(buttonId).disabled = !list.querySelector('input:checked'); }
        list.onchange = update;
        update();
      }
      function openDevicePicker() {
        var list = document.getElementById('device-pick-list');
        var html = '';
        DEVICE_POOL.forEach(function (d) {
          if (perm.deviceIds.has(d.id)) return;
          var st = catalogStatusChip(d.status, false, d.connectionLabel);
          html += '<label class="pick-item"><input type="checkbox" value="' + esc(d.id) + '" data-pick-dev><span class="perm-item-glyph"><i data-lucide="smartphone"></i></span><span class="perm-item-copy"><span class="perm-item-name">' + esc(d.name) + '</span><span class="perm-item-sub">' + esc(d.model) + '</span></span>' + st + '</label>';
        });
        list.innerHTML = html || (DEVICE_POOL.length
          ? '<div class="perm-empty">所有设备均已添加到该用户</div>'
          : '<div class="perm-empty">系统暂无设备，请先在设备管理中新增设备</div>');
        if (window.lucide) { lucide.createIcons(); }
        syncPicker(list, 'device-pick-confirm');
        openModal('modal-device-picker');
      }
      function confirmDevicePicker() {
        var picked = [];
        document.querySelectorAll('#device-pick-list input:checked').forEach(function (inp) { picked.push(inp.value); });
        var added = 0;
        picked.forEach(function (id) {
          if (!perm.deviceIds.has(id)) {
            perm.deviceIds.add(id);
            perm.controlIds.delete(id);
            added++;
          }
        });
        if (added) { renderPermDevices(); }
        closeModal('modal-device-picker');
      }
      function openConfigPicker() {
        var list = document.getElementById('config-pick-list');
        var html = '';
        ALAS_POOL.forEach(function (c) {
          if (perm.configIds.has(c.id)) return;
          var st = catalogStatusChip(c.status, true);
          html += '<label class="pick-item"><input type="checkbox" value="' + esc(c.id) + '" data-pick-cfg><span class="perm-item-glyph"><i data-lucide="bot"></i></span><span class="perm-item-copy"><span class="perm-item-name">' + esc(c.name) + '</span><span class="perm-item-sub">ALAS 配置</span></span>' + st + '</label>';
        });
        list.innerHTML = html || '<div class="perm-empty">没有可添加的配置</div>';
        if (window.lucide) { lucide.createIcons(); }
        syncPicker(list, 'config-pick-confirm');
        openModal('modal-config-picker');
      }
      function confirmConfigPicker() {
        var picked = [];
        document.querySelectorAll('#config-pick-list input:checked').forEach(function (inp) { picked.push(inp.value); });
        var added = 0;
        picked.forEach(function (id) {
          if (!perm.configIds.has(id)) {
            perm.configIds.add(id);
            added++;
          }
        });
        if (added) { renderPermConfigs(); }
        closeModal('modal-config-picker');
      }
      function permissionSnapshot() {
        function changed(selected, original) {
          return selected.size !== original.size || Array.from(selected).some(function (id) { return !original.has(id); });
        }
        return {
          changed: changed(perm.deviceIds, perm.devSnapshot) || changed(perm.controlIds, perm.controlSnapshot) ||
            changed(perm.configIds, perm.cfgSnapshot),
          devicePermissions: Array.from(perm.deviceIds).map(function (deviceId) {
            return { deviceId: deviceId, canView: true, canControl: perm.controlIds.has(deviceId) };
          }),
          configIds: Array.from(perm.configIds),
          deviceIdsBaseline: Array.from(perm.devSnapshot),
          configIdsBaseline: Array.from(perm.cfgSnapshot)
        };
      }
      function writePermissions(u, grants) {
        // Preserve grants added elsewhere while the editor was open.
        return window.ScrcpyGateApi.configured('users.permissions', { params: { id: u.id }, method: 'PUT', body: {
          devicePermissions: grants.devicePermissions, configIds: grants.configIds,
          deviceIdsBaseline: grants.deviceIdsBaseline, configIdsBaseline: grants.configIdsBaseline
        } });
      }

      /* ---------- 事件绑定 ---------- */
      document.getElementById('add-user-btn').addEventListener('click', openAddModal);
      document.getElementById('add-save').addEventListener('click', submitAdd);
      document.getElementById('add-role').addEventListener('change', updateAddPermissionRole);
      document.getElementById('add-alas-config').addEventListener('change', function () {
        updateAddAlasOptions();
        if (this.value) document.getElementById('add-alas-details').open = true;
        autoPairAlas('add', 'config');
      });
      document.getElementById('add-alas-device').addEventListener('change', function () {
        autoPairAlas('add', 'device');
      });
      document.getElementById('edit-alas-config').addEventListener('change', function () {
        var details = document.getElementById('edit-alas-details');
        if (details && this.value) details.open = true;
        autoPairAlas('edit', 'config');
      });
      document.getElementById('edit-alas-device').addEventListener('change', function () {
        autoPairAlas('edit', 'device');
      });
      document.getElementById('edit-save').addEventListener('click', submitEdit);
      document.getElementById('edit-role').addEventListener('change', updateRoleHint);
      document.getElementById('edit-enabled').addEventListener('change', function () { document.getElementById('edit-enabled-label').textContent = this.checked ? '已启用' : '已停用'; });
      document.getElementById('add-alas-visible').addEventListener('change', function () { syncAlasVisibleLabel('add'); });
      document.getElementById('edit-alas-visible').addEventListener('change', function () { syncAlasVisibleLabel('edit'); });
      document.getElementById('del-confirm').addEventListener('click', confirmDelete);
      document.getElementById('reset-save').addEventListener('click', submitReset);
      document.getElementById('device-pick-confirm').addEventListener('click', confirmDevicePicker);
      document.getElementById('config-pick-confirm').addEventListener('click', confirmConfigPicker);

      ['add-form', 'edit-form', 'reset-form'].forEach(function (id) {
        var f = document.getElementById(id);
        if (f) {
          f.addEventListener('submit', function (e) {
            e.preventDefault();
            if (id === 'add-form') { submitAdd(); }
            else if (id === 'edit-form') { submitEdit(); }
            else { submitReset(); }
          });
        }
      });

      document.querySelectorAll('[data-close]').forEach(function (b) {
        b.addEventListener('click', function () {
          var m = b.closest('.modal-mask');
          if (m) { closeModal(m.id); }
        });
      });
      document.querySelectorAll('.modal-mask').forEach(function (m) {
        m.addEventListener('click', function (e) {
          if (e.target !== m) return;
          closeModal(m.id);
        });
      });

      document.getElementById('users-search').addEventListener('input', function () { state.q = this.value; state.page = 1; render(); });
      document.getElementById('users-role-filter').addEventListener('change', function () { state.role = this.value; state.page = 1; render(); });
      document.getElementById('users-reset').addEventListener('click', clearFilters);
      document.getElementById('users-status-filter').addEventListener('click', function (event) {
        var button = event.target.closest('[data-scope]');
        if (!button) return;
        state.status = button.dataset.scope;
        state.page = 1;
        render();
      });
      document.getElementById('users-pager').addEventListener('click', function (e) {
        var btn = e.target.closest('.page-btn');
        if (!btn || btn.disabled) return;
        var p = btn.getAttribute('data-page');
        if (p === 'prev') { state.page--; }
        else if (p === 'next') { state.page++; }
        else { state.page = parseInt(p, 10); }
        render();
      });
      ['reset', 'delete'].forEach(function (action) {
        document.getElementById('user-details-' + action).addEventListener('click', function () {
          var u = userById(detailUserId);
          if (!u || (action === 'delete' && u.role === 'admin')) return;
          closeModal('modal-user-details');
          if (action === 'reset') openResetModal(u);
          else openDeleteModal(u);
        });
      });
      document.getElementById('user-details-remind').addEventListener('click', function () {
        var u = userById(detailUserId);
        if (!u) return;
        var button = this;
        button.disabled = true;
        window.ScrcpyGateApi.configured('users.password-reminder', { params: { id: u.id }, method: 'POST' })
          .then(function () {
            u.passwordReminderPending = true;
            var status = document.getElementById('user-password-reminder-state');
            if (status) status.textContent = u.mustChangePassword ? '强制修改密码' : '待下次登录提醒';
            showToast('已安排下次登录时提醒修改密码', 'success');
          }).catch(function (error) { showToast(apiError(error), 'error'); })
          .finally(function () { button.disabled = false; });
      });
      document.getElementById('user-details-body').addEventListener('toggle', function (e) {
        if (e.target.matches('[data-login-history]') && e.target.open) loadLoginHistory(e.target);
      }, true);
      document.getElementById('users-tbody').addEventListener('click', function (e) {
        var cf = e.target.closest('#clear-filters');
        if (cf) { clearFilters(); return; }
        var btn = e.target.closest('[data-act]');
        if (btn && btn.disabled) return;
        var row = e.target.closest('.user-row');
        if (!row) return;
        var u = userById(row.getAttribute('data-id'));
        if (!u) return;
        var act = btn ? btn.getAttribute('data-act') : 'details';
        if (act === 'details') { openUserDetails(u); }
        else if (act === 'edit') { openEditModal(u); }
      });
      document.getElementById('edit-form').addEventListener('click', function (e) {
        var rd = e.target.closest('[data-remove-dev]');
        if (rd) { removeDevice(rd.getAttribute('data-remove-dev')); return; }
        var rc = e.target.closest('[data-remove-cfg]');
        if (rc) { removeConfig(rc.getAttribute('data-remove-cfg')); return; }
        var btn = e.target.closest('button');
        if (!btn) return;
        var id = btn.id;
        if (id === 'perm-batch-btn') { enterBatch(); }
        else if (id === 'batch-all') { batchSelectAll(); }
        else if (id === 'batch-invert') { batchInvert(); }
        else if (id === 'batch-apply') { exitBatch(true); }
        else if (id === 'batch-cancel') { exitBatch(false); }
        else if (id === 'perm-add-device') { openDevicePicker(); }
        else if (id === 'perm-add-config') { openConfigPicker(); }
      });
      document.addEventListener('change', function (e) {
        var t = e.target;
        if (t.matches('[data-pick-dev],[data-pick-cfg]')) {
          var item = t.closest('.pick-item');
          if (item) { item.classList.toggle('checked', t.checked); }
        }
        if (t.matches('[data-batch-dev]')) {
          var deviceId = t.getAttribute('data-batch-dev');
          if (!perm.batchSnapshot || !perm.batchSnapshot.has(deviceId)) return;
          if (t.checked) perm.deviceIds.add(deviceId); else perm.deviceIds.delete(deviceId);
          document.getElementById('perm-device-count').textContent = perm.deviceIds.size;
        }
        if (t.matches('[data-perm-view]') && !t.checked) {
          removeDevice(t.getAttribute('data-perm-view'));
        }
        if (t.matches('[data-perm-control]')) {
          setDeviceControl(t.getAttribute('data-perm-control'), t.checked);
        }
      });

      /* ---------- 账户到期提醒 ---------- */
      var accountPolicy = { expiryReminderDays: 3 };
      function renderAccountPolicy() {
        var days = document.getElementById('account-policy-reminder');
        if (days) days.value = String(accountPolicy.expiryReminderDays);
      }
      function loadAccountPolicy() {
        if (!window.ScrcpyGateApi || !window.ScrcpyGateApi.isConfigured('account.policy')) return Promise.resolve();
        return window.ScrcpyGateApi.configured('account.policy').then(function (payload) {
          if (payload) { accountPolicy = payload; }
          renderAccountPolicy();
        }).catch(function () {});
      }
      function saveAccountPolicy() {
        var daysInput = document.getElementById('account-policy-reminder');
        var raw = daysInput ? Number(daysInput.value) : 0;
        if (!isFinite(raw) || raw < 0 || raw > 90) {
          showToast('到期提醒提前天数必须是 0-90 的整数', 'error');
          return;
        }
        var days = Math.round(raw);
        var btn = document.getElementById('account-policy-save');
        if (btn) btn.disabled = true;
        window.ScrcpyGateApi.configured('account.policy.update', {
          method: 'PUT',
          body: { expiryReminderDays: days }
        }).then(function (payload) {
          if (payload) { accountPolicy = payload; }
          renderAccountPolicy();
          showToast('账户到期策略已保存', 'success');
          return loadUsers();
        }).catch(function (error) {
          showToast(apiError(error), 'error');
        }).finally(function () {
          if (btn) btn.disabled = false;
        });
      }
      (function wireAccountPolicy() {
        var btn = document.getElementById('account-policy-save');
        if (btn) btn.addEventListener('click', saveAccountPolicy);
      })();

      /* ---------- 首次渲染：接口返回后显示数据 ---------- */
      render();
      renderAccountPolicy();
      loadAccountPolicy();
      loadUsers().catch(function () {});
      if (window.ScrcpyGateI18n && typeof window.ScrcpyGateI18n.on === 'function') {
        window.ScrcpyGateI18n.on(function () { render(); });
      }
    })();

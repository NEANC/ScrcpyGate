(function (window, document) {
  'use strict';

  var state = {
    user: null,
    loaded: false,
    error: null,
    promise: null
  };

  // 会话与管理页统一使用浏览器本地时间。
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  // Calendar inputs use local midnight. API timestamps may be in seconds or milliseconds.
  function timestampDate(value) {
    if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    let date;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
      const numeric = Number(raw);
      date = new Date(Math.abs(numeric) >= 1e12 ? numeric : numeric * 1000);
    } else {
      date = new Date(/^\d{4}-\d\d-\d\d$/.test(raw) ? raw + 'T00:00:00' : raw.replace(' ', 'T'));
    }
    return isNaN(date.getTime()) ? null : date;
  }
  // Compare calendar dates so end-of-day expiry and DST never add a day.
  function localDayIndex(date) {
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
  }
  function calendarDaysUntil(value) {
    const date = timestampDate(value);
    return date ? localDayIndex(date) - localDayIndex(new Date()) : null;
  }
  // A selected calendar date grants access until the end of that local day.
  function expiryEpoch(value) {
    const date = timestampDate(value);
    if (!date) return null;
    if (/^\d{4}-\d\d-\d\d$/.test(String(value).trim())) date.setHours(23, 59, 59, 0);
    return Math.floor(date.getTime() / 1000);
  }

  function fmtTs(ts) {
    if (ts === null || ts === undefined || ts === '') return '—';
    var d = timestampDate(ts);
    if (!d) return String(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function dateStr(ts) {
    if (ts === null || ts === undefined || ts === '') return '';
    var d = timestampDate(ts);
    if (!d) return '';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  // /api/me 返回的用户字段沿用服务端命名，补齐界面所需的角色与时间。
  function sessionUser(user) {
    const isAdmin = user.is_admin === true || user.role === 'admin';
    return {
      ...user,
      isAdmin,
      roleKey: isAdmin ? 'admin' : 'user',
      roleLabel: isAdmin ? '管理员' : '普通用户',
      displayName: user.username,
      expiresAt: dateStr(user.expires_at),
      lastLoginAt: user.last_login_at ? fmtTs(user.last_login_at) : null
    };
  }

  function value(user, keys, fallback) {
    if (!user) return fallback;
    for (var i = 0; i < keys.length; i++) {
      if (user[keys[i]] !== undefined && user[keys[i]] !== null && user[keys[i]] !== '') return String(user[keys[i]]);
    }
    return fallback;
  }

  function initials(label) {
    var text = String(label || '?').trim();
    return text ? text.substring(0, 1).toUpperCase() : '?';
  }

  function isAdmin(user) {
    return !!user && (user.roleKey === 'admin' || user.role === '管理员' || user.isAdmin === true);
  }

  function applyRoleUI(user) {
    // 管理员专属入口:普通用户隐藏
    document.querySelectorAll('[data-admin-only]').forEach(function (el) {
      el.style.display = isAdmin(user) ? '' : 'none';
    });
    // 管理页守卫:非管理员显示无权限遮罩
    var adminPage = document.querySelector('[data-admin-page]');
    if (adminPage && user && !isAdmin(user)) {
      if (!document.getElementById('sg-admin-guard')) {
        var guard = document.createElement('div');
        guard.id = 'sg-admin-guard';
        guard.setAttribute('role', 'alert');
        guard.innerHTML =
          '<style>#sg-admin-guard{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;background:var(--carbon-ambient,var(--admin-bg,#f2f2f7));}' +
          '#sg-admin-guard .guard-box{display:flex;flex-direction:column;align-items:center;gap:10px;max-width:min(92vw,360px);padding:32px 28px;border:1px solid var(--admin-border,rgba(0,0,0,.08));border-radius:16px;background:var(--admin-surface,var(--c-surface,#fff));box-shadow:0 24px 64px -12px rgba(0,0,0,.12);text-align:center;}' +
          '#sg-admin-guard .guard-box [data-lucide]{width:34px;height:34px;color:var(--trend-warn,#ff9f0a);}' +
          '#sg-admin-guard .guard-box b{font-size:16px;font-weight:700;color:var(--admin-text,var(--c-text,#1d1d1f));}' +
          '#sg-admin-guard .guard-box span{font-size:12.5px;color:var(--admin-muted,#6e6e73);line-height:1.55;}' +
          '#sg-admin-guard .guard-box a{display:inline-flex;align-items:center;justify-content:center;height:36px;margin-top:6px;padding:0 18px;border-radius:999px;background:var(--admin-brand,#007aff);color:#fff;font-size:13px;font-weight:600;text-decoration:none;}' +
          '</style>' +
          '<div class="guard-box"><i data-lucide="shield-off"></i><b>无管理权限</b><span>当前账号为普通用户，无法访问管理后台。请联系管理员开通权限，或返回投屏工作台。</span><a href="/mirror">返回投屏工作台</a></div>';
        adminPage.style.display = 'none';
        adminPage.parentNode.insertBefore(guard, adminPage);
        if (window.lucide) window.lucide.createIcons();
      }
    }
  }

  function render(user) {
    var displayName = value(user, ['displayName', 'name', 'username'], '当前账户');
    var username = value(user, ['email', 'username', 'handle'], '当前账户');
    var role = value(user, ['roleLabel', 'role'], '');
    var avatar = initials(displayName);

    document.querySelectorAll('.user-copy b, .menu-head b').forEach(function (el) {
      el.textContent = displayName;
    });
    document.querySelectorAll('.user-copy span, .menu-head div span').forEach(function (el) {
      el.textContent = role ? username + ' · ' + role : username;
    });
    document.querySelectorAll('.admin-avatar, .user-avatar').forEach(function (el) {
      if (!el.hasAttribute('data-static-avatar')) el.textContent = avatar;
    });
    document.querySelectorAll('[data-session-display-name]').forEach(function (el) {
      el.textContent = displayName;
    });
    document.querySelectorAll('[data-session-username]').forEach(function (el) {
      el.textContent = username;
    });
    document.querySelectorAll('[data-session-role]').forEach(function (el) {
      el.textContent = role;
    });
    // 投屏工作台顶栏(.user-meta 结构)
    document.querySelectorAll('.user-meta strong').forEach(function (el) {
      el.textContent = displayName;
    });
    document.querySelectorAll('.user-meta small').forEach(function (el) {
      el.textContent = role || '';
    });
  }

  function load(options) {
    options = options || {};
    if (state.promise && !options.force) return state.promise;
    function readSession(retries) {
      return window.ScrcpyGateApi.configured('session.current', { timeout: options.timeout }).catch(function (error) {
        var status = error && error.detail && error.detail.status;
        var transient = error && (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT' || status >= 500);
        if (!transient || !retries) throw error;
        return new Promise(function (resolve) {
          window.setTimeout(resolve, retries === 2 ? 1000 : 3000);
        }).then(function () { return readSession(retries - 1); });
      });
    }
    state.promise = readSession(2).then(function (payload) {
      state.user = sessionUser(payload.user);
      state.loaded = true;
      state.error = null;
      render(state.user);
      applyRoleUI(state.user);
      return state.user;
    }).catch(function (error) {
      state.loaded = false;
      state.error = error;
      state.promise = null;
      state.user = null;
      render(null);
      applyRoleUI(null);
      throw error;
    });
    return state.promise;
  }

  function start(options) {
    if (!window.ScrcpyGateApi) return Promise.reject(new Error('API client unavailable'));
    return load(options);
  }

  document.addEventListener('click', function (event) {
    // 退出登录只认账户菜单里的危险项：这里曾经是全局的 `.menu-item.danger`，
    // 于是任何页面只要用这个类做「删除/停用」这类危险动作，点一下就把自己登出了。
    // 账户菜单都是 `.menu-panel`（8 个后台页），/mirror 用 `.logout`/`data-logout`。
    var target = event.target && event.target.closest ? event.target.closest('.menu-item.logout, .menu-panel .menu-item.danger, [data-logout], #up-logout') : null;
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    window.ScrcpyGateApi.configured('auth.logout', { body: {} }).then(function () {
      try { window.location.href = '/login'; } catch (e) {}
    }).catch(function () {
      try { document.dispatchEvent(new CustomEvent('scrcpygate:logout-failed')); } catch (e) {}
    });
  }, true);

  window.ScrcpyGateSession = {
    pad2, timestampDate, fmtTs, dateStr, calendarDaysUntil, expiryEpoch,
    state: state,
    load: load,
    start: start,
    render: render,
    current: function () { return state.user; }
  };

  document.addEventListener('DOMContentLoaded', function () {
    start().catch(function () { /* The page renders its own unavailable state. */ });
  });
})(window, document);

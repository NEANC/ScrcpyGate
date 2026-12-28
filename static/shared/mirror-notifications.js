/* Mirror notification center.  The page supplies its display and API
 * dependencies so notification state does not become a second page store. */
(function (global) {
  'use strict';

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
  var ACCOUNT_FIELD_LABELS = {
    created: ['新建', 'created'],
    enabled: ['启用状态', 'enabled'],
    role: ['角色', 'role'],
    expires_at: ['到期时间', 'expiry'],
    password: ['密码', 'password']
  };

  // Use the current language on each render without reading the inbox again.
  function notificationMessage(kind, data, en) {
    var days = Number(data.days);
    var expires = Number(data.expires_at) > 0 ? global.ScrcpyGateSession.dateStr(data.expires_at) : '';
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

  // Keep inbox data and read state local to the workbench.
  function create(options) {
    options = options || {};
    var tr = options.tr || function (value) { return String(value == null ? '' : value); };
    // Both the title and notification details are inserted into HTML.
    function escHtml(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (character) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
      });
    }
    const api = global.ScrcpyGateApi;
    const display = global.ScrcpyGateDashboard;
    var closeFixedPops = options.closeFixedPops || function () {};
    var notifyBtn = document.getElementById('notify-btn');
    var notifyPop = document.getElementById('notify-pop');
    var notifyList = document.getElementById('notify-list');
    var notifyDot = document.getElementById('notify-dot');
    var notifyMarkAll = document.getElementById('notify-mark-all');
    var notifications = [];
    var loaded = false;
    var unreadFromServer = null;

    function unreadCount() {
      if (unreadFromServer !== null && isFinite(unreadFromServer)) {
        return Math.max(0, unreadFromServer);
      }
      return notifications.filter(function (item) { return item.read !== true; }).length;
    }

    function icon(type) {
      if (type === 'warn' || type === 'warning') return '<span class="notify-ic warn"><i data-lucide="triangle-alert"></i></span>';
      if (type === 'danger' || type === 'error') return '<span class="notify-ic danger"><i data-lucide="circle-alert"></i></span>';
      return '<span class="notify-ic info"><i data-lucide="info"></i></span>';
    }

    function time(value) {
      var full = display.formatTime(value);
      var relative = display.timeLabel(value);
      var iso = display.dateTime(value);
      var datetime = iso ? ' datetime="' + escHtml(iso) + '"' : '';
      return '<time class="notify-time"' + datetime + ' title="' + escHtml(full) + '">' + escHtml(relative || '—') + '</time>';
    }

    // The icon indicates severity and the message describes the event.
    function render() {
      if (!notifyList) return;
      if (!notifications.length) {
        notifyList.innerHTML = '<div class="notify-empty"><i data-lucide="bell-off"></i><span>' + escHtml(tr('暂无通知')) + '</span><small>' + escHtml(tr('新的通知将在出现时显示')) + '</small></div>';
      } else {
        const en = display.isEnglish();
        notifyList.innerHTML = notifications.map(function (item) {
          const titles = NOTIFICATION_TITLES[item.kind] || ['通知', 'Notice'];
          const title = titles[en ? 1 : 0];
          const detail = notificationMessage(item.kind, item.data || {}, en);
          var href = String(item.href || '').trim();
          return '<button class="notify-item' + (item.read !== true ? ' unread' : '') + '" type="button" data-notify-id="' + escHtml(item.id) + '"'
            + (href ? ' data-notify-href="' + escHtml(href) + '"' : '') + '>' +
            icon(item.severity) + '<span class="notify-copy"><span class="notify-line"><span class="notify-text">' + escHtml(title) + '</span></span>' +
            (detail ? '<span class="notify-detail">' + escHtml(detail) + '</span>' : '') + time(item.created_at) + '</span></button>';
        }).join('');
        notifyList.querySelectorAll('[data-notify-id]').forEach(function (item) {
          item.addEventListener('click', function () {
            var href = item.getAttribute('data-notify-href');
            markRead(item.getAttribute('data-notify-id'));
            if (href) global.location.href = href;
          });
        });
      }
      var unread = unreadCount();
      if (notifyDot) notifyDot.hidden = unread === 0;
      if (notifyMarkAll) notifyMarkAll.disabled = unread === 0;
      if (notifyBtn) {
        var label = unread > 0 ? tr('通知（' + unread + '）') : tr('通知');
        notifyBtn.setAttribute('aria-label', label);
        notifyBtn.setAttribute('title', label);
      }
      if (global.lucide) global.lucide.createIcons();
    }

    // The server's unread count includes notifications outside the current page.
    async function load() {
      try {
        const payload = await api.configured('notifications.list', {query:{limit:20}, timeout:20000});
        notifications = payload.items;
        unreadFromServer = payload.unread;
        loaded = true;
      } catch (error) {
        notifications = [];
        loaded = false;
        unreadFromServer = null;
      }
      render();
    }

    // Match the DOM string to the original numeric ID expected by Go.
    function markRead(id) {
      const target = notifications.find(item => String(item.id) === id);
      if (!target) return;
      target.read = true;
      unreadFromServer = null;
      render();
      return postRead({ids:[target.id]});
    }

    function markAllRead() {
      notifications.forEach(function (item) { item.read = true; });
      unreadFromServer = null;
      render();
      return postRead({ all: true });
    }

    function postRead(body) {
      return api.configured('notifications.markRead', {body, timeout:20000}).then(function (result) {
        // 服务端返回的未读数才是权威值：别让本地乐观更新和它长期不一致。
        if (result && result.unread != null) {
          unreadFromServer = Number(result.unread);
          render();
        }
        return result;
      }).catch(function () { return null; });
    }

    if (notifyBtn && notifyPop) {
      notifyBtn.addEventListener('click', function (event) {
        event.stopPropagation();
        var wasOpen = notifyPop.classList.contains('open');
        closeFixedPops();
        if (!wasOpen) {
          notifyPop.classList.add('open');
          var rect = notifyBtn.getBoundingClientRect();
          var width = notifyPop.offsetWidth || 320;
          notifyPop.style.left = Math.max(8, Math.min(rect.right - width, global.innerWidth - width - 8)) + 'px';
          notifyPop.style.top = Math.max(8, rect.bottom + 6) + 'px';
          notifyBtn.setAttribute('aria-expanded', 'true');
          if (!loaded) load();
        }
      });
    }
    if (notifyMarkAll) {
      notifyMarkAll.addEventListener('click', function () { markAllRead(); });
    }
    if (global.ScrcpyGateI18n && typeof global.ScrcpyGateI18n.on === 'function') {
      global.ScrcpyGateI18n.on(function () {
        if (loaded) render();
      });
    }

    return {load};
  }

  global.ScrcpyGateMirrorNotifications = Object.freeze({ create: create });
}(window));

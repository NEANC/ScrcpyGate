(function () {
  'use strict';
  if (window.lucide) window.lucide.createIcons();

  var PAGE_SIZE = 40;
  var LOGS = [];
  var AUDITS = [];
  var integrityData = {};
  var autoTimer = null;
  var logsLoadSeq = 0;
  var auditLoadSeq = 0;
  var filterTimers = {};
  var currentLogIndex = 0;
  var auditDetailSequence = 0;
  var requestedEventId = '';
  var requestedEventOpened = false;
  try { requestedEventId = new URLSearchParams(window.location.search).get('event_id') || ''; } catch (_) {}
  var state = {
    activeTab: location.hash === '#maintenance' && !requestedEventId ? 'maintenance' : 'audit', viewMode: 'structured',
    kw: '', time: '24h', dateFrom: '', dateTo: '',
    severity: 'all', source: 'all', device: 'all', user: 'all',
    auditKw: '', auditTime: '24h', auditDateFrom: '', auditDateTo: '',
    eventType: 'all', result: 'all', actor: 'all', auditDevice: 'all', target: '',
    rawWrap: true, autoOn: false
  };
  var page = {
    logs: { total: null, hasMore: false },
    audit: { total: null, hasMore: false, nextCursor: null }
  };
  var lastUpdated = '';

  var SEV_LABEL = { debug:'调试', info:'信息', warn:'警告', warning:'警告', error:'错误', critical:'严重' };
  var SRC_LABEL = { auth:'认证', account:'账户', device:'设备', quality:'画质传输', alas:'ALAS', system:'系统' };
  var SRC_ICON = { auth:'key', account:'user', device:'smartphone', quality:'sliders-horizontal', alas:'bot', system:'settings' };
  const api = window.ScrcpyGateApi;
  const labels = window.ScrcpyGateDashboard;
  const {fmtTs, timestampDate} = window.ScrcpyGateSession;

  // Keep timestamps in their original form until a row enters the visible page.
  function timeMarkup(value) {
    const iso = labels.dateTime(value);
    const datetime = iso ? ' datetime="' + esc(iso) + '"' : '';
    return '<time class="log-time"' + datetime + ' title="' + esc(labels.formatTime(value) || '—') + '">' + esc(labels.timeLabel(value) || '—') + '</time>';
  }

  // The list and detail view describe the same event, including anonymous requests.
  function auditTarget(event) {
    return labels.targetLabel(event) || ((event.target_type ? event.target_type + ' · ' : '') + (event.target_id || '—'));
  }

  function $(id) { return document.getElementById(id); }
  function tr(s) { return window.ScrcpyGateI18n ? window.ScrcpyGateI18n.t(String(s == null ? '' : s)) : String(s == null ? '' : s); }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
  function fmt(n) { return n == null || n === '' || isNaN(Number(n)) ? '—' : Number(n).toLocaleString('en-US'); }
  function icons() { if (window.lucide) window.lucide.createIcons(); }
  function toggle(el, on) { if (el) el.classList.toggle('is-hidden', !on); }
  // Local range and export errors already carry a user-facing message.
  function apiError(error) { return tr(error.code ? api.errorMessage(error) : error.message); }

  function showToast(msg, type) {
    var root = $('toast-root');
    if (!root) return;
    var icon = type === 'success' ? 'check-circle' : (type === 'error' ? 'alert-circle' : 'info');
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.innerHTML = '<i data-lucide="' + icon + '"></i><span></span>';
    el.querySelector('span').textContent = tr(msg);
    root.appendChild(el);
    icons();
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () { el.classList.remove('show'); setTimeout(function () { el.remove(); }, 240); }, 2600);
  }

  function copyText(txt, btn) {
    var done = function (ok) {
      var old = btn.innerHTML;
      btn.innerHTML = '<i data-lucide="' + (ok ? 'check' : 'copy') + '"></i>' + (ok ? tr('已复制') : tr('复制失败'));
      icons();
      setTimeout(function () { btn.innerHTML = old; icons(); }, 1200);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { done(true); }, function () { done(false); });
    } else {
      var ta = document.createElement('textarea');
      ta.value = txt;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(true); } catch (e) { done(false); }
      document.body.removeChild(ta);
    }
  }

  // The filter groups fatal errors with errors and both warning spellings together.
  function normalizeLogLevel(level) {
    var v = String(level || 'info').toLowerCase();
    if (v === 'warning') return 'warn';
    if (v === 'critical' || v === 'fatal') return 'error';
    return v;
  }
  // Preserve source filtering for plain-text lines without a logger name.
  function sourceOfEntry(entry) {
    var value = entry || {};
    var hay = String((value.logger || '') + ' ' + (value.event_name || '') + ' ' + (value.message || '')).toLowerCase();
    if (hay.indexOf('alas') >= 0) return 'alas';
    if (hay.indexOf('video') >= 0 || hay.indexOf('mirror') >= 0 || hay.indexOf('h264') >= 0 || hay.indexOf('stream') >= 0) return 'quality';
    if (hay.indexOf('device') >= 0 || hay.indexOf('adb') >= 0) return 'device';
    if (hay.indexOf('auth') >= 0 || hay.indexOf('login') >= 0 || hay.indexOf('security') >= 0 || hay.indexOf('csrf') >= 0) return 'auth';
    if (hay.indexOf('user') >= 0 || hay.indexOf('account') >= 0 || hay.indexOf('audit') >= 0) return 'account';
    return 'system';
  }

  // Runtime downloads and the visible table share one filtered batch.
  function adaptRuntimeEntry(e) {
    var attrs = e.attributes || {};
    var source = sourceOfEntry(e);
    var message = labels.readableText(e.message || '');
    var eventLabel = labels.runtimeEventLabel(e.event_name || e.event || '');
    var summary = message || eventLabel;
    var raw = e.raw || e.message || '';
    var deviceVal = attrs.device_id || attrs.device || attrs.device_ref || attrs.deviceId || '';
    var userVal = attrs.username || attrs.user || attrs.user_id || attrs.userId || attrs.actor || '';
    return {
      time: fmtTs(e.timestamp),
      timestamp: e.timestamp,
      level: normalizeLogLevel(e.severity),
      severity: e.severity,
      source: source,
      sourceLabel: SRC_LABEL[source] || source,
      sourceIcon: SRC_ICON[source] || 'file-text',
      device: deviceVal ? String(deviceVal) : 'none',
      deviceId: deviceVal ? String(deviceVal) : 'none',
      deviceLabel: deviceVal ? String(deviceVal) : '无设备',
      user: userVal ? String(userVal) : 'none',
      userId: userVal ? String(userVal) : 'none',
      userLabel: userVal ? String(userVal) : '无用户',
      ip: attrs.ip || attrs.client_ip || '—',
      sessionId: attrs.session || attrs.session_id || '—',
      eventId: e.request_id || e.event_name || '—',
      summary: summary || '—',
      message: message || summary,
      eventLabel: eventLabel,
      event: e.event_name || e.event,
      raw: raw || '—'
    };
  }

  // Server facets include the full batch. Include local values outside the facet limit.
  function optionsFor(facets, label, rows, key) {
    return (facets || []).map(item => ({value:item.id, label:item[label]}))
      .concat(rows.map(row => ({value:row[key], label:row[key]})));
  }
  function setSelectOptions(id, allLabel, noneText, options) {
    var sel = $(id);
    if (!sel) return;
    var current = sel.value || 'all';
    var currentLabel = sel.selectedOptions.length ? sel.selectedOptions[0].textContent : current;
    var seen = Object.create(null);
    var html = '<option value="all">' + esc(tr(allLabel)) + '</option>';
    if (noneText) html += '<option value="none">' + esc(tr(noneText)) + '</option>';
    options.forEach(function (opt) {
      var value = opt.value;
      if (!value || value === 'None' || value === 'all' || value === 'none' || seen[value]) return;
      seen[value] = true;
      html += '<option value="' + esc(value) + '">' + esc(opt.label || value) + '</option>';
    });
    if (current !== 'all' && current !== 'none' && !seen[current]) {
      html += '<option value="' + esc(current) + '">' + esc(currentLabel) + '</option>';
    }
    sel.innerHTML = html;
    sel.value = Array.prototype.some.call(sel.options, function (o) { return o.value === current; }) ? current : 'all';
  }
  // Use local midnight for today and the browser's local datetime inputs for custom ranges.
  function timeRange(range, from, to) {
    const days = {'24h':1, '7d':7, '30d':30}[range];
    if (days) return {from_ts:Math.floor(Date.now() / 1000) - days * 86400};
    if (range === 'today') return {from_ts:new Date().setHours(0,0,0,0) / 1000};
    const bounds = {};
    if (range === 'custom') {
      if (from) bounds.from_ts = Math.floor(Date.parse(from) / 1000);
      if (to) bounds.to_ts = Math.floor(Date.parse(to) / 1000);
      if (bounds.from_ts > bounds.to_ts) throw new Error('结束时间不能早于开始时间');
    }
    return bounds;
  }

  // Preserve untimed text lines when applying a date filter to a mixed log.
  function runtimeMatches(row, bounds, keyword) {
    const time = timestampDate(row.timestamp);
    if (time) {
      const ts = Math.floor(time.getTime() / 1000);
      if (ts < bounds.from_ts || ts > bounds.to_ts) return false;
    }
    if (keyword && ![row.summary, row.raw, row.source].join(' ').toLowerCase().includes(keyword)) return false;
    return (state.severity === 'all' || state.severity === row.level) &&
      (state.source === 'all' || state.source === row.source) &&
      (state.device === 'all' || state.device === row.device) &&
      (state.user === 'all' || state.user === row.user);
  }

  // Keep the first page's absolute time range for pagination and export.
  function auditFilters() {
    const filters = timeRange(state.auditTime, state.auditDateFrom, state.auditDateTo);
    const fields = {keyword:state.auditKw.trim(), category:state.eventType, outcome:state.result,
      actor:state.actor, device_id:state.auditDevice, target:state.target.trim()};
    for (const [key, value] of Object.entries(fields)) {
      if (value && value !== 'all') filters[key] = value;
    }
    return filters;
  }

  var auditFacetsRequest = null;
  var auditFacetsAt = 0;
  // Filter options can be reused across pages and never block a retry after a failed read.
  function fetchAuditFacets() {
    if (!auditFacetsRequest || Date.now() - auditFacetsAt > 60000) {
      auditFacetsAt = Date.now();
      auditFacetsRequest = api.configured('logs.audit.facets', {timeout:20000}).catch(function () {
        auditFacetsRequest = null;
        return {};
      });
    }
    return auditFacetsRequest;
  }

  function setLoading(on) {
    var btn = $('refresh-btn');
    if (btn) {
      btn.classList.toggle('loading', !!on);
      btn.disabled = !!on;
    }
  }
  var runtimeRows = [], runtimeEnds = [], runtimeId = '', nextEnd = 0;
  function resetRuntime() {
    runtimeEnds = [];
    runtimeId = '';
    nextEnd = 0;
  }
  function listRuntimeFiles() {
    api.configured('logs.storage', {force:true, cache:false}).then(function (payload) {
      var select = $('runtime-file'), selected = select.value;
      select.options.length = 1;
      (payload.segments || []).forEach(function (n) {
        select.add(new Option('webscrcpy.log.' + n, n));
      });
      select.value = selected;
      if (!select.value) { select.value = '0'; resetRuntime(); loadLogs().catch(function () {}); }
    }).catch(function (error) { showToast(apiError(error), 'error'); });
  }
  $('runtime-file').onchange = function () { resetRuntime(); loadLogs().catch(function () {}); };
  $('runtime-newest').onclick = function () { resetRuntime(); listRuntimeFiles(); loadLogs().catch(function () {}); };
  $('runtime-older').onclick = function () {
    if (!nextEnd) return;
    runtimeEnds.push(nextEnd);
    nextEnd = 0;
    loadLogs().catch(function () {});
  };
  // Page within a single filtered batch without downloading the file again.
  async function loadLogs(options = {}) {
    const requestSeq = ++logsLoadSeq;
    page.logs.pending = true;
    renderFooter();
    setLoading(!options.silent);
    try {
      if (!options.append) {
        const bounds = timeRange(state.time, state.dateFrom, state.dateTo);
        const keyword = state.kw.trim().toLowerCase();
        const query = {lines:2000, segment:Number($('runtime-file').value)};
        if (runtimeEnds.length) {
          query.end = runtimeEnds[runtimeEnds.length - 1];
          query.identity = runtimeId;
        }
        $('runtime-older').disabled = true;
        const {entries, meta} = await api.configured('logs.list', {query, timeout:20000});
        if (requestSeq !== logsLoadSeq) return;
        runtimeRows = entries.slice().reverse().map(adaptRuntimeEntry).filter(row => runtimeMatches(row, bounds, keyword));
        runtimeId = meta.file_id;
        nextEnd = meta.next_end;
        $('runtime-older').disabled = !nextEnd;
        $('runtime-range').textContent = tr('当前批次') + ' ' + (runtimeEnds.length + 1) + ' · ' + tr('筛选和导出仅限本批，最多 2000 行');
        setSelectOptions('logs-device', '全部设备', '无设备', optionsFor(meta.facets.devices, 'name', runtimeRows, 'device'));
        setSelectOptions('logs-user', '全部用户', '无用户', optionsFor(meta.facets.users, 'username', runtimeRows, 'user'));
        lastUpdated = new Date().toLocaleString();
      }
      LOGS = runtimeRows.slice(0, (options.append ? LOGS.length : 0) + PAGE_SIZE);
      page.logs = {total:runtimeRows.length, hasMore:LOGS.length < runtimeRows.length};
      renderLoaded(options, '日志已刷新');
    } catch (error) {
      if (requestSeq !== logsLoadSeq) return;
      showLoadError(options, error);
      throw error;
    } finally { if (requestSeq === logsLoadSeq) setLoading(false); }
  }

  // Keep raw events for copying and translate only while rendering.
  async function loadAudits(options = {}) {
    const requestSeq = ++auditLoadSeq;
    page.audit.pending = true;
    renderFooter();
    setLoading(!options.silent);
    try {
      const filters = options.append ? page.audit.filters : auditFilters();
      const query = {...filters, limit:PAGE_SIZE};
      if (options.append) query.before = page.audit.nextCursor;
      const [{logs, page:info}, facets] = await Promise.all([
        api.configured('logs.audit', {query, timeout:20000}), fetchAuditFacets()
      ]);
      if (requestSeq !== auditLoadSeq) return;
      const list = logs.slice().reverse();
      AUDITS = options.append ? AUDITS.concat(list) : list;
      if (!options.append) {
        page.audit.total = info.total;
        page.audit.filters = filters;
      }
      page.audit.pending = false;
      page.audit.hasMore = info.has_more;
      page.audit.nextCursor = info.next_cursor;
      lastUpdated = new Date().toLocaleString();
      setSelectOptions('logs-actor', '全部操作者', '未认证用户', optionsFor(facets.actors, 'username', AUDITS, 'username'));
      setSelectOptions('audit-device', '全部设备', '', (facets.devices || []).map(item => ({value:item.id, label:item.name})));
      renderLoaded(options, '审计记录已刷新');
      openRequestedEvent();
    } catch (error) {
      if (requestSeq !== auditLoadSeq) return;
      showLoadError(options, error);
      throw error;
    } finally { if (requestSeq === auditLoadSeq) setLoading(false); }
  }

  // Both tabs clear stale warnings only after a successful read.
  function renderLoaded(options, message) {
    $('logs-fail-banner').classList.add('is-hidden');
    renderAll();
    if (options.show) showToast(message, 'success');
  }

  // The maintenance tab has its own request status.
  function showLoadError(options, error) {
    if (options.silent && state.activeTab === 'maintenance') return;
    $('logs-fail-banner').classList.remove('is-hidden');
    $('logs-fail-banner').querySelector('.banner-msg').textContent = apiError(error);
    showToast(apiError(error), 'error');
  }
  function debounceFilter(key, fn) {
    if (page[state.activeTab]) page[state.activeTab].pending = true;
    renderFooter();
    if (filterTimers[key]) window.clearTimeout(filterTimers[key]);
    filterTimers[key] = window.setTimeout(function () { filterTimers[key] = null; fn(); }, 350);
  }
  function loadActive(options) { return state.activeTab === 'logs' ? loadLogs(options) : loadAudits(options); }

  function renderStats() {
    $('tab-logs-count').textContent = fmt(page.logs.total == null ? LOGS.length : page.logs.total);
    $('tab-audit-count').textContent = fmt(page.audit.total == null ? AUDITS.length : page.audit.total);
    $('refresh-meta-text').textContent = lastUpdated ? tr('最后更新') + ' ' + lastUpdated + (state.autoOn ? '' : ' · ' + tr('自动刷新已关闭')) : tr('等待服务端数据');
  }
  function renderLogs() {
    $('logs-tbody').innerHTML = LOGS.map(function (l, i) {
      return '<tr data-idx="' + i + '" tabindex="0">'
        + '<td>' + timeMarkup(l.timestamp) + '</td>'
        + '<td><span class="level-chip ' + esc(l.level) + '"><span class="mini-dot"></span>' + esc(tr(SEV_LABEL[l.level] || l.level)) + '</span></td>'
        + '<td><span class="source-chip"><i data-lucide="' + esc(l.sourceIcon) + '"></i>' + esc(tr(l.sourceLabel)) + '</span></td>'
        + '<td>' + esc(l.device === 'none' ? tr('无设备') : l.deviceLabel) + '</td><td>' + esc(l.user === 'none' ? tr('无用户') : l.userLabel) + '</td>'
        + '<td class="summary-cell">' + esc(l.summary) + '</td>'
        + '<td style="text-align:right"><button class="row-btn view" type="button" data-idx="' + i + '"><i data-lucide="eye"></i>' + esc(tr('查看')) + '</button></td></tr>';
    }).join('');
    toggle($('logs-empty'), LOGS.length === 0);
    icons();
  }
  function renderAudits() {
    $('audit-tbody').innerHTML = AUDITS.map(function (a, i) {
      var resultClass = labels.resultClass(a);
      var target = auditTarget(a);
      return '<tr data-idx="' + i + '" tabindex="0">'
        + '<td>' + timeMarkup(a.ts) + '</td>'
        + '<td><div class="audit-event"><strong>' + esc(labels.title(a)) + '</strong><span>' + esc(labels.categoryLabel(a)) + '</span></div></td>'
        + '<td><div class="audit-subject"><strong>' + esc(a.username || tr('未认证用户')) + '</strong><span>' + esc(target) + '</span></div></td>'
        + '<td><span class="result-chip ' + esc(resultClass) + '"><span class="mini-dot"></span>' + esc(labels.resultLabel(a)) + '</span></td>'
        + '<td><span class="level-chip ' + esc(labels.severity(a)) + '"><span class="mini-dot"></span>' + esc(labels.severityLabel(a)) + '</span></td>'
        + '<td><span class="audit-request-id" title="' + esc(a.request_id || '—') + '">' + esc(a.request_id || '—') + '</span></td>'
        + '<td style="text-align:right"><button class="row-btn view audit-view-btn" type="button" data-idx="' + i + '" aria-label="查看事件详情"><i data-lucide="chevron-right"></i></button></td></tr>';
    }).join('');
    $('audit-raw-list').innerHTML = AUDITS.map(function (a, i) {
      return '<div class="raw-line" tabindex="0" data-idx="' + i + '"><code>' + esc(JSON.stringify(a)) + '</code><button class="raw-copy" type="button" data-idx="' + i + '"><i data-lucide="copy"></i>' + esc(tr('复制')) + '</button></div>';
    }).join('');
    $('audit-raw-list').classList.toggle('wrap', state.rawWrap);
    $('raw-count').textContent = AUDITS.length + ' ' + tr('条记录');
    toggle($('audit-empty'), AUDITS.length === 0);
    toggle($('audit-structured'), state.viewMode === 'structured');
    toggle($('audit-raw'), state.viewMode === 'raw');
    icons();
  }
  function renderContent() {
    var isLogs = state.activeTab === 'logs';
    toggle($('logs-run-view'), isLogs);
    toggle($('audit-view'), !isLogs);
    if (isLogs) renderLogs(); else renderAudits();
  }
  function renderFooter() {
    var p = state.activeTab === 'logs' ? page.logs : page.audit;
    var len = state.activeTab === 'logs' ? LOGS.length : AUDITS.length;
    var total = p.total == null ? len : p.total;
    $('logs-footer-info').textContent = len ? tr('共 ' + fmt(total) + ' 条 · 显示 1-' + len) : tr('暂无记录');
    $('export-btn').disabled = !total || !!p.pending;
    $('load-more-btn').disabled = !!p.pending;
    $('load-more-btn').hidden = !p.hasMore;
  }
  function renderAll() { renderStats(); renderContent(); renderFooter(); }

  var logDialogOpener = null;
  function openLogDetail(i) {
    var l = LOGS[i]; if (!l) return;
    if (!$('log-drawer').classList.contains('open')) logDialogOpener = document.activeElement;
    currentLogIndex = i;
    $('log-drawer-meta').textContent = (labels.formatTime(l.timestamp) || '—') + ' · ' + tr(l.sourceLabel) + ' · ' + l.eventId;
    $('log-drawer-raw').textContent = l.raw;
    $('ld-time').textContent = labels.formatTime(l.timestamp) || '—';
    $('ld-level').textContent = tr(SEV_LABEL[l.level] || l.level);
    $('ld-source').textContent = tr(l.sourceLabel);
    $('ld-device').textContent = l.device === 'none' ? tr('无设备') : l.deviceLabel;
    $('ld-user').textContent = l.user === 'none' ? tr('无用户') : l.userLabel;
    $('ld-session').textContent = l.sessionId;
    $('ld-event').textContent = l.eventId;
    $('log-drawer-prev').disabled = i <= 0;
    $('log-drawer-next').disabled = i >= LOGS.length - 1;
    $('log-drawer').classList.add('open');
    $('drawer-mask').classList.add('open');
    $('log-drawer').setAttribute('aria-hidden', 'false');
    $('log-drawer').removeAttribute('inert');
    if (!$('log-drawer').contains(document.activeElement)) $('log-drawer-close').focus({ preventScroll: true });
  }
  function stepLogDetail(delta) { openLogDetail(currentLogIndex + delta); }
  function closeLogDrawer() {
    var dialog = $('log-drawer');
    if (!dialog.classList.contains('open')) return;
    if (dialog.contains(document.activeElement)) {
      if (logDialogOpener && logDialogOpener.isConnected && !logDialogOpener.closest('[inert]')) logDialogOpener.focus({ preventScroll: true });
      else document.activeElement.blur();
    }
    dialog.classList.remove('open');
    dialog.setAttribute('aria-hidden', 'true');
    dialog.setAttribute('inert', '');
    $('drawer-mask').classList.remove('open');
  }
  function auditJson(value) {
    try { return JSON.stringify(value == null ? {} : value, null, 2); } catch (e) { return '{}'; }
  }
  // Display the same fields for a list row and a freshly fetched event.
  function renderAuditDetail(a) {
    const title = labels.title(a);
    const reason = labels.reasonLabel(a);
    $('am-time').textContent = labels.formatTime(a.ts) || '—';
    $('am-event').textContent = a.event_id || a.id;
    $('am-request').textContent = a.request_id || '—';
    $('am-actor').textContent = (a.username || tr('未认证用户')) + (a.actor_role ? ' · ' + a.actor_role : '');
    $('am-action').textContent = title;
    $('am-action').title = a.action || '';
    $('am-target').textContent = auditTarget(a);
    $('am-result').textContent = labels.resultLabel(a);
    $('am-result').className = 'v ' + labels.resultClass(a);
    $('am-severity').textContent = labels.severityLabel(a);
    $('am-ip').textContent = a.source_ip || '—';
    $('am-schema').textContent = a.schema_version || '—';
    $('am-reason').textContent = reason || tr('未记录');
    $('am-reason').title = a.reason || '';
    $('am-desc').textContent = labels.readableText(a.detail) || reason || title;
    $('am-user-agent').textContent = a.user_agent || tr('未记录');
    $('am-metadata').textContent = auditJson(a.metadata);
    $('am-integrity').textContent = auditJson({sequence_id:a.id, previous_hash:a.prev_hash || null,
      event_hash:a.event_hash || null, dedupe_key:a.dedupe_key || null});
    $('audit-modal-copy').dataset.raw = JSON.stringify(a);
  }
  function auditDetailError(error) {
    // 审计日志有保留上限，被裁剪掉的事件再点开就会 404 —— 给出明确原因，
    // 而不是把它显示成普通的"资源不存在"。
    var status = error && error.detail && error.detail.status;
    if (status === 404) return tr('该事件已被日志保留策略裁剪，可按事件 ID 在审计链里核对');
    return apiError(error);
  }
  // A deep link may point outside the currently loaded audit page.
  function openAuditDetail(i, id) {
    const row = AUDITS[i];
    if (row) {
      id = row.event_id || row.id;
      renderAuditDetail(row);
      $('audit-modal-mask').classList.add('open');
    }
    if (!id) return;
    const sequence = ++auditDetailSequence;
    $('audit-modal-status').textContent = tr('正在加载完整事件详情…');
    $('audit-modal-status').className = 'detail-load-status loading';
    api.configured('logs.audit.detail', {params:{id}, timeout:20000}).then(function ({event}) {
      if (sequence !== auditDetailSequence) return;
      renderAuditDetail(event);
      $('audit-modal-status').textContent = tr('事件详情已加载');
      $('audit-modal-status').className = 'detail-load-status ready';
      $('audit-modal-mask').classList.add('open');
    }).catch(function (error) {
      if (sequence !== auditDetailSequence) return;
      if (!row) {
        requestedEventOpened = false;
        showToast(auditDetailError(error), 'error');
        return;
      }
      $('audit-modal-status').textContent = auditDetailError(error);
      $('audit-modal-status').className = 'detail-load-status error';
    });
  }
  function closeAuditModal() { auditDetailSequence += 1; $('audit-modal-mask').classList.remove('open'); }
  function openRequestedEvent() {
    if (!requestedEventId || requestedEventOpened) return;
    state.activeTab = 'audit';
    syncTabUI();
    requestedEventOpened = true;
    openAuditDetail(AUDITS.findIndex(item => String(item.event_id || item.id) === requestedEventId), requestedEventId);
  }

  function syncTabUI() {
    var isLogs = state.activeTab === 'logs', maintenance = state.activeTab === 'maintenance';
    if (maintenance) window.ScrcpyGateRuntimeSettings.ensureLoaded();
    if (maintenance || location.hash === '#maintenance') {
      history.replaceState(null, '', location.pathname + location.search + (maintenance ? '#maintenance' : ''));
    }
    toggle($('logs-panel'), !maintenance);
    toggle($('log-maintenance'), maintenance);
    toggle($('runtime-tools'), isLogs);
    $('tab-maintenance').classList.toggle('active', maintenance);
    $('tab-maintenance').setAttribute('aria-selected', String(maintenance));
    $('tab-logs').classList.toggle('active', isLogs);
    $('tab-audit').classList.toggle('active', state.activeTab === 'audit');
    $('tab-logs').setAttribute('aria-selected', isLogs ? 'true' : 'false');
    $('tab-audit').setAttribute('aria-selected', String(state.activeTab === 'audit'));
    toggle($('logs-filter-bar'), isLogs);
    toggle($('audit-filter-bar'), !isLogs);
    toggle($('view-seg'), !isLogs);
    toggle($('integrity-check-btn'), !isLogs);
    renderAll();
  }
  function syncViewSeg() {
    $('view-structured').classList.toggle('active', state.viewMode === 'structured');
    $('view-raw').classList.toggle('active', state.viewMode === 'raw');
  }
  function toggleCustomRange() { toggle($('logs-date-range'), $('logs-time').value === 'custom'); }
  function toggleAuditRange() { toggle($('audit-date-range'), $('audit-time').value === 'custom'); }

  function clearAllFilters() {
    state.kw = ''; $('logs-search').value = '';
    state.time = '24h'; $('logs-time').value = '24h';
    state.dateFrom = ''; state.dateTo = ''; $('logs-date-from').value = ''; $('logs-date-to').value = '';
    state.auditKw = ''; $('audit-search').value = '';
    state.auditTime = '24h'; $('audit-time').value = '24h';
    state.auditDateFrom = ''; state.auditDateTo = ''; $('audit-date-from').value = ''; $('audit-date-to').value = '';
    state.severity = 'all'; $('logs-severity').value = 'all';
    state.source = 'all'; $('logs-source').value = 'all';
    state.device = 'all'; $('logs-device').value = 'all';
    state.user = 'all'; $('logs-user').value = 'all';
    state.eventType = 'all'; $('logs-event-type').value = 'all';
    state.result = 'all'; $('logs-result').value = 'all';
    state.actor = 'all'; $('logs-actor').value = 'all';
    state.auditDevice = 'all'; $('audit-device').value = 'all';
    state.target = ''; $('logs-target').value = '';
    toggleCustomRange(); toggleAuditRange();
    syncExtraFilterCounts();
    loadActive({ show:false }).catch(function () {});
  }

  function syncExtraFilterCounts() {
    document.querySelectorAll('.filter-disclosure').forEach(function (details) {
      var count = Array.from(details.querySelectorAll('select, input')).filter(function (field) {
        return field.value && field.value !== 'all';
      }).length;
      var badge = details.querySelector('.filter-active-count');
      badge.textContent = count ? '(' + count + ')' : '';
      badge.hidden = !count;
    });
  }

  function updateRefreshUI() {
    var running = state.autoOn;
    $('auto-switch').checked = running;
    var dot = $('refresh-meta-dot');
    if (dot) {
      dot.classList.toggle('on', running);
      dot.title = running ? tr('自动刷新已开启') : tr('自动刷新已关闭');
    }
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    if (running) autoTimer = setInterval(function () {
      if (document.visibilityState === 'visible' && state.activeTab !== 'maintenance' && !(state.activeTab === 'logs' && (runtimeEnds.length || $('runtime-file').value !== '0'))) loadActive({ silent:true }).catch(function () {});
    }, 60000);
    renderStats();
  }

  function closeExportPop() { $('export-pop').classList.remove('open'); }
  function showExportPop() {
    var btn = $('export-btn');
    var pop = $('export-pop');
    var count = state.activeTab === 'logs' ? runtimeRows.length : page.audit.total;
    $('export-desc').textContent = tr('将导出当前筛选视图中的记录：' + count + ' 条');
    var r = btn.getBoundingClientRect();
    var w = 210, h = 178;
    pop.style.left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)) + 'px';
    pop.style.top = Math.max(8, (r.bottom + h + 8 > window.innerHeight) ? (r.top - h - 8) : (r.bottom + 8)) + 'px';
    pop.classList.add('open');
  }
  // Reject incomplete or changed audit snapshots instead of downloading a partial file.
  async function auditExport(filters, count) {
    const {from_ts, to_ts} = filters;
    if ((to_ts != null && from_ts == null) ||
        (from_ts != null && (to_ts ?? Math.floor(Date.now() / 1000)) - from_ts > 31 * 86400)) {
      throw new Error('自定义导出最长 31 天，请缩小范围或使用完整日志');
    }
    const body = {...filters, format:'json', all_time:from_ts == null && to_ts == null};
    const {events, truncated} = await api.configured('logs.export', {body, timeout:20000});
    if (truncated) throw new Error('结果过多，请缩小时间范围后导出');
    if (events.length !== count) throw new Error('审计记录已变化，请刷新后重新导出');
    return events;
  }

  // Use the same CSV escaping for runtime and audit data, including spreadsheet formulas.
  function exportContent(rows, audit, format) {
    if (format === 'json') return JSON.stringify(rows, null, 2);
    if (format === 'csv') {
      const columns = audit
        ? ['ts','event_id','username','actor_role','action','target_type','target_id','outcome','reason','severity','request_id','source_ip','detail','metadata']
        : ['time','level','source','user','device','summary','raw'];
      return api.toCsv(columns, rows);
    }
    if (!audit) return rows.map(row => row.raw).join('\n');
    return rows.map(e => [fmtTs(e.ts), e.username, e.action, e.outcome, e.source_ip, e.detail].join(' | ')).join('\n');
  }

  // Runtime export covers this batch, while the audit endpoint returns all matching pages.
  async function doExport(format) {
    closeExportPop();
    if ($('export-btn').disabled) return;
    const audit = state.activeTab === 'audit';
    try {
      const rows = audit ? await auditExport(page.audit.filters, page.audit.total) : runtimeRows;
      const content = exportContent(rows, audit, format);
      if (!content) throw new Error('导出内容不可用');
      const blob = new Blob([content], {type:format === 'json' ? 'application/json' : 'text/plain'});
      api.saveBlob(blob, 'scrcpygate-' + (audit ? 'audit' : 'runtime') + '.' + (format === 'text' ? 'txt' : format));
      showToast('导出任务已提交', 'success');
    } catch (error) {
      showExportError(error);
    }
  }

  // Both download paths distinguish permission errors from unavailable data.
  function showExportError(error) {
    const status = error.detail?.status;
    $(status === 401 || status === 403 ? 'logs-permission-banner' : 'logs-export-fail-banner').classList.remove('is-hidden');
    showToast(apiError(error), 'error');
  }

  // Keep ZIP data binary and use a fixed filename for each export scope.
  async function exportFullLogs(event) {
    var button = event.currentTarget;
    var runtimeOnly = button.id === 'export-runtime-btn';
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.querySelector('span').textContent = tr('正在导出…');
    showToast(runtimeOnly ? '正在整理运行日志，请稍候' : '正在整理全部保留的日志，请稍候', 'info');
    try {
      const blob = await api.configured('logs.export.full', {
        query: {runtime_only: runtimeOnly}, body: {}, accept: 'application/zip', timeout: 180000
      });
      if (!(blob instanceof Blob)) throw new Error('export_content_unavailable');
      api.saveBlob(blob, runtimeOnly ? 'scrcpygate-logs-runtime.zip' : 'scrcpygate-logs-full.zip');
      showToast(runtimeOnly ? '运行日志已生成，开始下载 ZIP' : '完整日志已生成，开始下载 ZIP', 'success');
    } catch (error) {
      showExportError(error);
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.querySelector('span').textContent = tr(runtimeOnly ? '导出运行日志' : '导出完整日志');
    }
  }

  // The verifier returns its first failing audit ID and the number of pruned rows.
  function renderIntegrity(report) {
    integrityData = report;
    $('integrity-details-btn').disabled = !report.error;
    for (const id of ['integrity-status','integrity-result']) {
      $(id).className = 'result-chip ' + (report.ok ? 'success' : 'fail');
      $(id).innerHTML = '<span class="mini-dot"></span>' + esc(tr(report.ok ? '通过' : '未通过'));
    }
    $('integrity-time').textContent = new Date().toLocaleString();
    $('integrity-range').textContent = tr('全部保留的审计记录');
    $('integrity-verified').textContent = fmt(report.checked ?? 0) + ' ' + tr('条');
    $('integrity-failed').textContent = report.pruned_count == null ? '—' : fmt(report.pruned_count) + ' ' + tr('条');
    icons();
  }
  function runIntegrityCheck(showMessage) {
    var btn = $('integrity-check-btn');
    btn.classList.add('loading');
    btn.disabled = true;
    btn.querySelector('span').textContent = tr('检查中…');
    return api.configured('logs.integrity', {body:{}, timeout:20000}).then(function (payload) {
      renderIntegrity(payload);
      if (showMessage) showToast(integrityData.ok ? '审计校验通过' : '审计校验未通过，请查看详情', integrityData.ok ? 'success' : 'error');
      return payload;
    }).catch(function (error) {
      showToast(apiError(error), 'error');
      throw error;
    }).finally(function () {
      btn.classList.remove('loading');
      btn.disabled = false;
      btn.querySelector('span').textContent = tr('检查完整性');
    });
  }
  function openIntegrityIssues() {
    var reasons = { state_missing:'缺少校验状态', chain_link_mismatch:'记录与前一条哈希不一致',
      event_hash_mismatch:'记录内容与哈希不一致', chain_head_mismatch:'记录数量或链尾不一致',
      verification_failed:'校验服务异常，请稍后重试' };
    $('integrity-issue-empty').classList.add('is-hidden');
    $('integrity-issue-list').textContent = tr(reasons[integrityData.error] || '未知错误') +
      (integrityData.audit_id ? ' · ID ' + integrityData.audit_id : '') + ' (' + integrityData.error + ')';
    $('integrity-modal-mask').classList.add('open');
  }

  function bindFilters() {
    $('logs-search').addEventListener('input', function () { state.kw = this.value; debounceFilter('logs-search', function () { loadLogs({ silent:true }).catch(function () {}); }); });
    $('logs-time').addEventListener('change', function () { state.time = this.value; toggleCustomRange(); loadLogs({ show:false }).catch(function () {}); });
    $('logs-date-from').addEventListener('change', function () { state.dateFrom = this.value; loadLogs({ show:false }).catch(function () {}); });
    $('logs-date-to').addEventListener('change', function () { state.dateTo = this.value; loadLogs({ show:false }).catch(function () {}); });
    $('logs-severity').addEventListener('change', function () { state.severity = this.value; loadLogs({ show:false }).catch(function () {}); });
    $('logs-source').addEventListener('change', function () { state.source = this.value; loadLogs({ show:false }).catch(function () {}); });
    $('logs-device').addEventListener('change', function () { state.device = this.value; loadLogs({ show:false }).catch(function () {}); });
    $('logs-user').addEventListener('change', function () { state.user = this.value; loadLogs({ show:false }).catch(function () {}); });
    $('audit-search').addEventListener('input', function () { state.auditKw = this.value; debounceFilter('audit-search', function () { loadAudits({ silent:true }).catch(function () {}); }); });
    $('audit-time').addEventListener('change', function () { state.auditTime = this.value; toggleAuditRange(); loadAudits({ show:false }).catch(function () {}); });
    $('audit-date-from').addEventListener('change', function () { state.auditDateFrom = this.value; loadAudits({ show:false }).catch(function () {}); });
    $('audit-date-to').addEventListener('change', function () { state.auditDateTo = this.value; loadAudits({ show:false }).catch(function () {}); });
    $('logs-event-type').addEventListener('change', function () { state.eventType = this.value; loadAudits({ show:false }).catch(function () {}); });
    $('logs-result').addEventListener('change', function () { state.result = this.value; loadAudits({ show:false }).catch(function () {}); });
    $('logs-actor').addEventListener('change', function () { state.actor = this.value; loadAudits({ show:false }).catch(function () {}); });
    $('audit-device').addEventListener('change', function () { state.auditDevice = this.value; loadAudits({ show:false }).catch(function () {}); });
    $('logs-target').addEventListener('input', function () { state.target = this.value; debounceFilter('logs-target', function () { loadAudits({ silent:true }).catch(function () {}); }); });
  }

  $('tab-maintenance').onclick = function () { state.activeTab = 'maintenance'; syncTabUI(); };
  window.addEventListener('hashchange', function () {
    if (location.hash === '#maintenance') $('tab-maintenance').click();
    else if (state.activeTab === 'maintenance') $('tab-audit').click();
  });
  $('tab-logs').addEventListener('click', function () { if (state.activeTab !== 'logs') { state.activeTab = 'logs'; syncTabUI(); listRuntimeFiles(); loadLogs({ show:false }).catch(function () {}); } });
  $('tab-audit').addEventListener('click', function () { if (state.activeTab !== 'audit') { state.activeTab = 'audit'; syncTabUI(); loadAudits({ show:false }).catch(function () {}); } });
  $('view-structured').addEventListener('click', function () { state.viewMode = 'structured'; syncViewSeg(); renderContent(); renderFooter(); });
  $('view-raw').addEventListener('click', function () { state.viewMode = 'raw'; syncViewSeg(); renderContent(); renderFooter(); });
  $('auto-switch').addEventListener('change', function () { state.autoOn = this.checked; updateRefreshUI(); showToast(state.autoOn ? '自动刷新已开启' : '自动刷新已关闭', 'info'); });
  $('refresh-btn').addEventListener('click', function () { loadActive({ show:true }).catch(function () {}); });
  $('logs-fail-retry').addEventListener('click', function () { loadActive({ show:true }).catch(function () {}); });
  $('export-btn').addEventListener('click', function (e) { e.stopPropagation(); showExportPop(); });
  var storageReport = null;
  function fileSize(value) {
    if (!Number.isFinite(value)) return tr('暂不可用');
    var units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'], index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
    return value.toFixed(index ? 1 : 0) + ' ' + units[index];
  }
  async function checkStorage() {
    if ($('storage-check').disabled) return;
    $('storage-check').disabled = $('storage-clean').disabled = true;
    $('storage-summary').textContent = tr('检测中…');
    storageReport = null;
    try {
      var report = await api.configured('logs.storage', {force:true, cache:false});
      storageReport = report;
      $('disk-runtime').textContent = fileSize(report.active_bytes + report.rotated_bytes);
      $('disk-active').textContent = tr('当前写入') + ' ' + fileSize(report.active_bytes);
      $('disk-retired').textContent = fileSize(report.rotated_bytes);
      $('disk-files').textContent = tr('轮转文件') + ' × ' + report.rotated_count;
      $('disk-audit').textContent = fileSize(report.audit_bytes == null ? null : report.audit_bytes + report.access_bytes);
      $('disk-db-detail').textContent = tr('审计') + ' ' + fileSize(report.audit_bytes) + ' · ' + tr('访问') + ' ' + fileSize(report.access_bytes);
      $('ram-total').textContent = fileSize(report.video_bytes + report.alas_bytes);
      $('ram-detail').textContent = tr('投屏') + ' ' + fileSize(report.video_bytes) + ' · ALAS ' + fileSize(report.alas_bytes);
      $('storage-summary').textContent = tr('可清理') + ' ' + fileSize(report.rotated_bytes);
      $('storage-status').textContent = tr('运行日志包含历史文件。缓存仅统计投屏首帧及后续帧、ALAS 静态资源的内容大小。');
      $('storage-clean').disabled = !report.rotated_count;
    } catch (error) {
      $('storage-summary').textContent = tr('检测失败');
      $('storage-status').textContent = apiError(error);
      $('storage-panel').querySelectorAll('strong,small').forEach(function (node) { node.textContent = '—'; });
    } finally { $('storage-check').disabled = false; }
  }
  $('storage-panel').addEventListener('toggle', function () { if (this.open) checkStorage(); });
  $('storage-check').onclick = checkStorage;
  $('storage-clean').onclick = function () {
    if (!storageReport) return;
    $('storage-target').textContent = $('disk-files').textContent + ' · ' + fileSize(storageReport.rotated_bytes);
    $('storage-confirm').showModal();
  };
  $('storage-cancel').onclick = function () { $('storage-confirm').close(); };
  $('storage-apply').onclick = async function () {
    if (!storageReport || $('storage-clean').disabled) return;
    $('storage-confirm').close();
    $('storage-check').disabled = $('storage-clean').disabled = true;
    try {
      var result = await api.configured('logs.cleanup', {
        body:{ scope:'rotated', snapshot:storageReport.snapshot }
      });
      var message = tr('已清理') + ' ' + fileSize(result.removed_bytes);
      if (result.failed) message += ' · ' + tr('删除失败') + ' × ' + result.failed;
      showToast(message, result.failed ? 'error' : 'success');
      if (state.activeTab !== 'maintenance') loadActive({ silent:true }).catch(function () {});
    } catch (error) { showToast(apiError(error), 'error'); }
    finally { $('storage-check').disabled = false; checkStorage(); }
  };
  $('export-runtime-btn').addEventListener('click', exportFullLogs);
  $('export-all-btn').addEventListener('click', exportFullLogs);
  $('export-csv').addEventListener('click', function () { doExport('csv'); });
  $('export-json').addEventListener('click', function () { doExport('json'); });
  $('export-text').addEventListener('click', function () { doExport('text'); });
  $('logs-permission-close').addEventListener('click', function () { $('logs-permission-banner').classList.add('is-hidden'); });
  $('logs-export-fail-close').addEventListener('click', function () { $('logs-export-fail-banner').classList.add('is-hidden'); });
  $('raw-wrap-btn').addEventListener('click', function () {
    state.rawWrap = !state.rawWrap;
    this.setAttribute('aria-pressed', state.rawWrap ? 'true' : 'false');
    var span = this.querySelector('span');
    if (span) span.textContent = state.rawWrap ? tr('自动换行') : tr('单行显示');
    $('audit-raw-list').classList.toggle('wrap', state.rawWrap);
  });
  $('log-drawer-prev').addEventListener('click', function () { stepLogDetail(-1); });
  $('log-drawer-next').addEventListener('click', function () { stepLogDetail(1); });
  $('load-more-btn').addEventListener('click', function () { loadActive({ append:true }).catch(function () {}); });
  $('log-drawer-close').addEventListener('click', closeLogDrawer);
  $('drawer-mask').addEventListener('click', function (e) { if (e.target === this) closeLogDrawer(); });
  $('log-drawer-copy').addEventListener('click', function () { copyText($('log-drawer-raw').textContent, this); });
  $('audit-modal-close').addEventListener('click', closeAuditModal);
  $('audit-modal-mask').addEventListener('click', function (e) { if (e.target === this) closeAuditModal(); });
  $('audit-modal-copy').addEventListener('click', function () { copyText(this.dataset.raw || '{}', this); });
  $('integrity-check-btn').addEventListener('click', function () { runIntegrityCheck(true).catch(function () {}); });
  $('integrity-details-btn').addEventListener('click', openIntegrityIssues);
  $('integrity-modal-close').addEventListener('click', function () { $('integrity-modal-mask').classList.remove('open'); });
  $('integrity-modal-ok').addEventListener('click', function () { $('integrity-modal-mask').classList.remove('open'); });
  $('integrity-modal-mask').addEventListener('click', function (e) { if (e.target === this) this.classList.remove('open'); });
  $('logs-empty-clear').addEventListener('click', clearAllFilters);
  $('audit-empty-clear').addEventListener('click', clearAllFilters);
  document.querySelectorAll('[data-clear-log-filters]').forEach(function (button) {
    button.addEventListener('click', clearAllFilters);
  });
  document.querySelectorAll('.filter-extra').forEach(function (filters) {
    filters.addEventListener('input', syncExtraFilterCounts);
    filters.addEventListener('change', syncExtraFilterCounts);
  });

  document.addEventListener('click', function (e) {
    var viewBtn = e.target.closest ? e.target.closest('.logs-table .row-btn.view') : null;
    if (viewBtn) { openLogDetail(parseInt(viewBtn.getAttribute('data-idx'), 10)); return; }
    var logRow = e.target.closest ? e.target.closest('#logs-tbody tr[data-idx]') : null;
    if (logRow) { openLogDetail(parseInt(logRow.getAttribute('data-idx'), 10)); return; }
    var rawCopy = e.target.closest ? e.target.closest('.raw-copy') : null;
    if (rawCopy) {
      var item = AUDITS[parseInt(rawCopy.getAttribute('data-idx'), 10)];
      if (item) copyText(JSON.stringify(item), rawCopy);
      return;
    }
    var rawLine = e.target.closest ? e.target.closest('#audit-raw-list .raw-line') : null;
    if (rawLine) { openAuditDetail(parseInt(rawLine.getAttribute('data-idx'), 10)); return; }
    var auditRow = e.target.closest ? e.target.closest('#audit-tbody tr[data-idx]') : null;
    if (auditRow) { openAuditDetail(parseInt(auditRow.getAttribute('data-idx'), 10)); return; }
    if (!e.target.closest('#export-pop') && !e.target.closest('#export-btn')) closeExportPop();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeLogDrawer(); closeAuditModal(); closeExportPop(); $('integrity-modal-mask').classList.remove('open'); }
    if (e.key === 'Tab' && $('log-drawer').classList.contains('open')) {
      var dialog = $('log-drawer');
      var nodes = Array.prototype.filter.call(dialog.querySelectorAll('button, [href], [tabindex]'), function (node) {
        return !node.disabled && node.tabIndex >= 0 && node.getClientRects().length;
      });
      if (nodes.length) {
        var first = nodes[0], last = nodes[nodes.length - 1];
        if (!dialog.contains(document.activeElement) || (e.shiftKey ? document.activeElement === first : document.activeElement === last)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    }
    if (e.key === 'Enter' || e.key === ' ') {
      var logRow = e.target.closest ? e.target.closest('#logs-tbody tr[data-idx]') : null;
      if (logRow) { e.preventDefault(); openLogDetail(parseInt(logRow.getAttribute('data-idx'), 10)); return; }
      var auditRow = e.target.closest ? e.target.closest('#audit-tbody tr[data-idx]') : null;
      if (auditRow) { e.preventDefault(); openAuditDetail(parseInt(auditRow.getAttribute('data-idx'), 10)); return; }
      var rawLine = e.target.closest ? e.target.closest('#audit-raw-list .raw-line') : null;
      if (rawLine) { e.preventDefault(); openAuditDetail(parseInt(rawLine.getAttribute('data-idx'), 10)); }
    }
  });

  /* ---------- 日志保存时长（审计日志 + 运行日志轮转段；固定档位，0 = 不清理） ---------- */
  var LOG_RETENTION_OPTIONS = [0, 1, 3, 7, 15, 30];
  var retentionInputs = {
    logRetentionDays: 'log-retention-days', runtimeRetentionDays: 'runtime-retention-days',
    accessRetentionDays: 'access-retention-days'
  };
  var savedRetention;
  function retentionDirty() {
    return !!savedRetention && Object.keys(retentionInputs).some(function (key) {
      return Number($(retentionInputs[key]).value) !== savedRetention[key];
    });
  }
  function syncRetentionSave() { $('log-retention-save').disabled = !retentionDirty(); }
  Object.keys(retentionInputs).forEach(function (key) {
    $(retentionInputs[key]).addEventListener('change', syncRetentionSave);
  });
  window.addEventListener('beforeunload', function (event) {
    if (!retentionDirty()) return;
    event.preventDefault(); event.returnValue = '';
  });
  function renderLogRetention({settings}) {
    var names = {logRetentionDays:tr('审计'), runtimeRetentionDays:tr('运行日志'), accessRetentionDays:tr('访问记录')};
    var labels = Object.keys(retentionInputs).map(function (key) {
      var days = settings[key];
      if (LOG_RETENTION_OPTIONS.indexOf(days) < 0) throw new Error('Invalid retention value');
      $(retentionInputs[key]).value = String(days);
      return names[key] + ' ' + (days ? days + ' ' + tr('天') : tr('不清理'));
    });
    savedRetention = settings;
    $('log-retention-state').textContent = labels.join(' · ');
    syncRetentionSave();
  }
  function loadLogRetention() {
    return api.configured('logs.retention', {timeout:20000}).then(renderLogRetention)
      .catch(function (error) { $('log-retention-state').textContent = apiError(error); });
  }
  $('log-retention-save').onclick = function () {
    if (!savedRetention) return;
    var updates = {};
    Object.keys(retentionInputs).forEach(function (key) {
      var days = Number($(retentionInputs[key]).value);
      if (days !== savedRetention[key]) updates[key] = days;
    });
    // Changing audit retention must not silently change the former shared file policy.
    if (updates.logRetentionDays !== undefined) updates.runtimeRetentionDays = Number($('runtime-retention-days').value);
    if (!Object.keys(updates).length) return;
    $('log-retention-save').disabled = true;
    api.configured('logs.retention.update', {body:updates, timeout:20000}).then(function (payload) {
      renderLogRetention(payload);
      showToast('日志保存时长已保存', 'success');
    }).catch(function (error) { showToast(apiError(error), 'error'); })
      .finally(syncRetentionSave);
  };

  bindFilters();
  state.autoOn = $('auto-switch').checked;
  syncViewSeg();
  syncTabUI();
  updateRefreshUI();
  if (window.ScrcpyGateI18n && typeof window.ScrcpyGateI18n.on === 'function') {
    window.ScrcpyGateI18n.on(function () {
      // Runtime summaries are localized, while the original log line stays unchanged.
      for (const row of runtimeRows) {
        const localized = labels.runtimeEventLabel(row.event);
        if (row.summary === row.eventLabel) row.summary = row.message = localized;
        row.eventLabel = localized;
      }
      renderAll();
      if (window.lucide) window.lucide.createIcons();
    });
  }
  loadAudits({ show:false }).catch(function () {});
  loadLogRetention();
})();

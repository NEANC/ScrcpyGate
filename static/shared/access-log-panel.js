/* 访问明细面板负责采集开关、保留时长和分页查询。 */
(function () {
  var root = document.querySelector('.vis-card');
  if (!root) return;

  var enabled = document.getElementById('vis-enabled');
  var retention = document.getElementById('vis-retention');
  var status = document.getElementById('vis-status');
  var rows = document.getElementById('vis-ip-rows');
  var more = document.getElementById('vis-more');
  var query = document.getElementById('vis-filter-ip');
  var windowSelect = document.getElementById('vis-filter-window');
  var statusSelect = document.getElementById('vis-filter-status');
  var codeInput = document.getElementById('vis-filter-code');
  var pollInput = document.getElementById('vis-filter-admin-poll');
  var state = { beforeId: null, loading: false, sequence: 0, records: [] };

  // Escape server values before inserting a row.
  const esc = window.ScrcpyGateUi.escapeHtml;

  // Present request times in the local timezone.
  function timeLabel(seconds) {
    return seconds ? new Date(Number(seconds) * 1000).toLocaleString() : '—';
  }

  // Keep pagination and time filters in the same query.
  function filters() {
    var end = Math.floor(Date.now() / 1000);
    var params = { from_ts: end - Number(windowSelect.value || 86400), to_ts: end, limit: 50 };
    var ip = query.value.trim();
    if (ip) params.source_ip = ip;
    if (statusSelect.value) params.status_class = statusSelect.value;
    if (codeInput.value) params.status = codeInput.value;
    if (pollInput.checked) params.include_admin_poll = 1;
    return params;
  }

  // Display only the redacted fields returned for this filter.
  function render(items) {
    rows.innerHTML = items.length ? items.map(function (item) {
      return '<tr><td>' + esc(timeLabel(item.ts)) + '</td>'
        + '<td class="vis-ip">' + esc(item.source_ip) + '</td>'
        + '<td>' + esc(item.method) + '</td>'
        + '<td class="vis-path" title="' + esc(item.route_template || item.path_sample) + '">' + esc(item.route_template || item.path_sample) + '</td>'
        + '<td' + (Number(item.status) >= 400 ? ' class="vis-bad"' : '') + '>' + esc(item.status) + '</td>'
        + '<td>' + esc(item.account || (item.identity === 'anonymous' ? '未登录' : item.identity)) + '</td>'
        + '<td><button type="button" class="guard-preset vis-ban-btn" data-ip="' + esc(item.source_ip) + '">封禁 IP</button></td></tr>';
    }).join('') : '<tr><td class="table-empty" colspan="7"><span>没有访问明细</span></td></tr>';
  }

  /* loadRecords fetches one bounded page and keeps the server cursor for the next page. */
  function loadRecords(reset) {
    if (state.loading && !reset) return;
    if (reset) {
      state.beforeId = null;
      state.records = [];
    }
    state.loading = true;
    var sequence = ++state.sequence;
    var params = filters();
    if (state.beforeId) params.before_id = state.beforeId;
    window.ScrcpyGateApi.configured('access.records', { query: params, force: true }).then(function (data) {
      if (sequence !== state.sequence) return;
      state.records = reset ? data.items : state.records.concat(data.items);
      render(state.records);
      state.beforeId = data.page.next_before_id;
      more.hidden = !data.page.has_more;
      enabled.setAttribute('aria-checked', String(data.enabled));
      retention.value = String(data.retention_days);
    }).catch(function (error) {
      if (sequence !== state.sequence) return;
      rows.innerHTML = '<tr><td class="table-empty" colspan="7">' + esc(error.message || '加载失败') + '</td></tr>';
      more.hidden = true;
    }).finally(function () {
      if (sequence === state.sequence) state.loading = false;
    });
  }

  /* saveSettings persists the user's collection preference through the admin settings API. */
  function saveSettings(changes, message) {
    window.ScrcpyGateApi.configured('access.settings.update', { method: 'PUT', body: changes }).then(function () {
      status.textContent = message;
      loadRecords(true);
    }).catch(function (error) {
      status.textContent = '保存失败：' + (error.message || '未知错误');
      loadRecords(true);
    });
  }

  // Export all matches within the server's limit, independent of the page cursor.
  function exportRecords(format) {
    var api = window.ScrcpyGateApi;
    var button = document.getElementById('vis-' + format);
    button.disabled = true;
    status.textContent = '正在导出…';
    api.configured('access.export', { body: filters() }).then(function (data) {
      if (!data.records.length) {
        status.textContent = '导出内容为空，没有可下载的记录。';
        return;
      }
      var csv = format === 'csv';
      var columns = ['ts', 'source_ip', 'ip_version', 'identity', 'account', 'method', 'kind',
        'route_template', 'path_sample', 'status', 'duration_ms', 'decision', 'request_id', 'user_agent'];
      var content = csv ? api.toCsv(columns, data.records) : JSON.stringify(data, null, 2);
      api.saveBlob(new Blob([content], { type: csv ? 'text/csv' : 'application/json' }), 'scrcpygate-access.' + format);
      status.textContent = data.truncated ? '导出的记录达到上限，只包含最新的部分；缩小时间范围可导出全部。' : '已导出当前筛选范围内的访问记录。';
    }).catch(function (error) {
      status.textContent = '导出失败：' + api.errorMessage(error);
    }).finally(function () { button.disabled = false; });
  }

  document.getElementById('vis-csv').addEventListener('click', function () { exportRecords('csv'); });
  document.getElementById('vis-json').addEventListener('click', function () { exportRecords('json'); });
  enabled.addEventListener('click', function () {
    var next = enabled.getAttribute('aria-checked') !== 'true';
    enabled.setAttribute('aria-checked', String(next));
    saveSettings({ accessLogEnabled: next }, next ? '已开始记录访问。' : '已停止记录访问。');
  });
  retention.addEventListener('change', function () {
    saveSettings({ accessRetentionDays: Number(retention.value) }, '访问记录保留设置已保存。');
  });
  document.getElementById('vis-apply').addEventListener('click', function () { loadRecords(true); });
  document.getElementById('vis-refresh').addEventListener('click', function () { loadRecords(true); });
  more.addEventListener('click', function () { loadRecords(false); });
  rows.addEventListener('click', function (event) {
    var button = event.target.closest('.vis-ban-btn');
    if (button) document.dispatchEvent(new CustomEvent('scrcpygate:ban-edit', { detail: { ip: button.dataset.ip } }));
  });
  document.addEventListener('scrcpygate:ban-changed', function () { loadRecords(true); });
  loadRecords(true);
})();

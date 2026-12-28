'use strict';

// ALAS 管理、授权和工作台操作使用 Go 接口返回的公开设备标识。
window.ScrcpyGateAlasApi = function createAlasApi({
    state, apiGet, apiPost, apiPut, apiRequest, requireSuccessful, settingBoolean, userStatusOf, dateStr,
    dashboardAlasEntry, deviceConnection, fmtTs, unsupportedError
}) {

  function alasConnState(status) {
    var s = String(status || '').toLowerCase();
    if (s === 'disconnected' || s === 'unreachable' || s === 'timeout') return 'unreachable';
    if (s === 'error') return 'error';
    if (s === 'running' || s === 'stopped' || s === 'idle') return 'connected';
    return 'unchecked';
  }

  // The same state model is used for the overview and for a single-instance refresh.
  function instanceState(own) {
    return {
      state:own ? dashboardAlasEntry(own, null, null).code : 'unknown',
      task:own?.task || '自动化任务', guardEnabled:own?.guard_enabled === true, stopReason:own?.error || null
    };
  }

  // One admin snapshot has all grants, devices and the running state of each instance.
  function adaptAlasOverview(data) {
    const {settings, status, assignments} = data;
    const users = data.users.map(u => ({
      id:u.username, name:u.username, role:u.role, status:userStatusOf(u), expiry:dateStr(u.expires_at),
      deviceIds:u.role === 'admin' ? null : (u.device_ids || [])
    }));
    const devices = data.devices.map(d => ({id:d.device_id, name:d.name, ...deviceConnection(d)}));
    const remote = new Set(status.remote_configs || []);
    const statuses = new Map((status.config_statuses || []).map(item => [item.config, item]));
    const bound = new Map();
    state.alasRelationsMap = Object.create(null);
    const relations = assignments.map(a => {
      const id = a.username + ':' + a.config_name;
      const device = a.device_id || '';
      if (!bound.has(a.config_name)) bound.set(a.config_name, device);
      state.alasRelationsMap[id] = {username:a.username, configName:a.config_name, deviceId:device};
      return { id, userId:a.username, cfgId:a.config_name, device, def:!!a.is_default,
        run:a.can_run === true, edit:!!a.can_edit, updatedAt:fmtTs(a.updated_at) };
    });
    const configs = Array.from(new Set([...bound.keys(), ...remote]), name => {
      const own = statuses.get(name) || (status.config === name ? status : null);
      return { id:name, name, device:bound.get(name) || '', bound:bound.has(name), available:remote.has(name),
        ...instanceState(own) };
    });
    return {
      users, devices, configs, relations, serviceEnabled:settings.enabled,
      workbenchAlasVisible:settings.workbench_alas_visible, baseUrl:settings.base_url,
      hiddenTasks:settings.hidden_tasks, hiddenWebUIMenus:settings.hidden_webui_menus,
      connection:{state:status.connection_state || alasConnState(status.status)},
      passwordSet:settings.password_set, passwordKey:settings.password_key,
      syncedAt:status.checked_at ? fmtTs(status.checked_at) : '—'
    };
  }

  // Initial load and explicit synchronizations refresh the catalog and live states.
  function handlerAlasOverview() {
    return apiRequest('/api/admin/alas', {query:{refresh:'1'},force:true}).then(adaptAlasOverview);
  }

  // Both the grid and the editor use the same cache-only poll by default.
  function readAlasStatuses(opts) {
    return apiRequest('/api/admin/overview/alas', {
      query: opts?.runtime ? {runtime:'1'} : {}, force:true, cache:false
    });
  }

  // Only update runtime fields. Guard preferences and catalog membership are edited separately.
  async function cachedAlasStates() {
    const snapshot = await readAlasStatuses();
    const states = new Map();
    for (const row of snapshot.config_statuses || []) {
      const {state, task, stopReason} = instanceState(row);
      states.set(row.config, {state, task, stopReason});
    }
    return {enabled:snapshot.enabled, states};
  }

  function handlerAlasSettingsUpdate(opts) {
    var body = (opts && opts.body) || {};
    var req = {};
    if (body.enabled !== undefined) req.enabled = !!body.enabled;
    if (body.baseUrl !== undefined) req.base_url = body.baseUrl;
    var workbenchVisible = body.workbenchAlasVisible;
    if (workbenchVisible === undefined) workbenchVisible = body.workbench_alas_visible;
    if (workbenchVisible !== undefined) req.workbench_alas_visible = settingBoolean(workbenchVisible, true);
    if (body.hiddenTasks !== undefined) req.hidden_tasks = body.hiddenTasks;
    if (body.hiddenWebUIMenus !== undefined) req.hidden_webui_menus = body.hiddenWebUIMenus;
    if (body.password !== undefined) req.password = body.password;
    return apiPut('/api/admin/alas', req).then(function (r) {
      return r.status ? adaptAlasOverview(r) : r;
    });
  }

  function handlerAlasConfigAction(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var configName = body.configId || params.id || body.config_name;
    return apiPost('/api/admin/alas/toggle', {
      config_name: configName,
      device_id: body.deviceId || body.device_id || '',
      action: body.action || 'toggle'
    }).then(function (r) { return requireSuccessful(r, 'ALAS 配置操作失败'); });
  }

  function handlerAlasRelationUpdate(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var relId = params.id;
    var rel = state.alasRelationsMap[relId];
    var req = {
      username: body.userId || (rel && rel.username),
      config_name: body.configId || (rel && rel.configName),
      can_run: body.canRun === true,
      can_edit: body.canEdit !== undefined ? !!body.canEdit : false
    };
    if (body.deviceId !== undefined) req.device_id = body.deviceId || null;
    if (body.isDefault !== undefined) req.is_default = !!body.isDefault;
    if (body.grantView !== undefined) req.grant_view = !!body.grantView;
    if (body.confirmMove !== undefined) req.confirm_move = !!body.confirmMove;
    return apiPut('/api/admin/alas/permissions', req).then(function (r) {
      return requireSuccessful(r, 'ALAS 权限保存失败') || { ok: true };
    });
  }

  function handlerAlasRelationCreate(opts) {
    var body = (opts && opts.body) || {};
    var req = {
      username: body.userId,
      config_name: body.configId,
      can_run: body.canRun === true,
      can_edit: body.canEdit !== undefined ? !!body.canEdit : false
    };
    if (body.deviceId !== undefined) req.device_id = body.deviceId || null;
    if (body.isDefault !== undefined) req.is_default = !!body.isDefault;
    if (body.grantView !== undefined) req.grant_view = !!body.grantView;
    if (body.confirmMove !== undefined) req.confirm_move = !!body.confirmMove;
    return apiPut('/api/admin/alas/permissions', req).then(function (r) {
      return requireSuccessful(r, 'ALAS 权限保存失败') || { ok: true };
    });
  }

  function handlerAlasRelationDelete(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var relId = params.id || body.relationId;
    var rel = state.alasRelationsMap[relId] || {};
    if (!rel.username || !rel.configName) return Promise.reject(unsupportedError('未找到要解除的 ALAS 绑定'));
    return apiPut('/api/admin/alas/permissions', {
      username: rel.username, config_name: rel.configName, enabled: false, is_default: false
    }).then(function (r) {
      return requireSuccessful(r, 'ALAS 绑定解除失败') || { ok: true };
    });
  }

  function handlerAlasRelationBulk(opts) {
    var body = (opts && opts.body) || {};
    var userId = body.userId;
    var relations = body.relations || [];
    var chain = Promise.resolve();
    relations.forEach(function (r) {
      chain = chain.then(function () {
        var rel = state.alasRelationsMap[r.id] || {};
        var req = {
          username: userId || rel.username,
          config_name: rel.configName,
          can_run: r.canRun === true,
          can_edit: r.canEdit !== undefined ? !!r.canEdit : false,
          is_default: !!r.isDefault
        };
        if (rel.deviceId) req.device_id = rel.deviceId;
        return apiPut('/api/admin/alas/permissions', req).then(function (payload) {
          return requireSuccessful(payload, 'ALAS 权限保存失败');
        });
      });
    });
    return chain.then(function () { return { ok: true }; });
  }

  function handlerAlasConnectionCheck(opts) {
    var body = (opts && opts.body) || {};
    var req = {};
    if (body.baseUrl) req.base_url = body.baseUrl;
    if (body.password !== undefined) req.password = body.password;
    return apiPost('/api/admin/alas/check', req).then(function (payload) {
      var d = (payload && payload.data && typeof payload.data === 'object') ? payload.data : (payload || {});
      return {
        state: d.state || (d.ok ? 'connected' : 'unreachable'),
        status: d.state || '',
        checkedAt: new Date().toLocaleString(),
        baseUrl: d.base_url || ''
      };
    }).catch(function (error) {
      var status = error && error.detail && error.detail.status;
      return {
        state: error && error.code === 'TIMEOUT' ? 'timeout' : 'unreachable',
        status: String(status || ''),
        checkedAt: new Date().toLocaleString(),
      };
    });
  }

  function handlerAlasConfigStatus(opts) {
    var config = opts && opts.params && opts.params.id || '';
    return apiRequest('/api/admin/alas', { query: { config: config, refresh: '1' }, force: true }).then(function (admin) {
      return instanceState(admin.status);
    });
  }

  function handlerAlasConfigs(opts) {
    var query = (opts && opts.query) || {};
    var serverQuery = {};
    if (query.device_id) serverQuery.device_id = query.device_id;
    return apiGet('/api/alas/configs', serverQuery).then(function (payload) {
      var configs = (payload.configs || []).map(function (c) {
        return {
          id: c.config_name,
          config_id: c.config_name,
          configId: c.config_name,
          name: c.config_name,
          config_name: c.config_name,
          displayName: c.config_name,
          task: '自动化任务',
          can_run: c.can_run === true,
          can_edit: c.can_edit === true,
          is_default: c.is_default === true,
          // 管理员没有绑定时后端会回退到 ALAS 配置目录，这不是绑定关系；
          // 顶部 ALAS 状态项据此判断「未绑定不显示」。
          admin_fallback: c.admin_fallback === true,
          state: 'stopped',
        };
      });
      return { configs: configs, default_config: payload.default_config || '' };
    });
  }

  function handlerAlasStatus(opts) {
    var query = (opts && opts.query) || {};
    var serverQuery = {};
    if (query.config) serverQuery.config = query.config;
    if (query.device_id) serverQuery.device_id = query.device_id;
    if (opts && opts.force) serverQuery.refresh = '1';
    return apiRequest('/api/alas/status', { query:serverQuery, cache:false }).then(function (payload) {
      var status = payload.status || 'unknown';
      var labels = { running: '运行中', error: '异常', unbound: '未绑定', stopped: '已停止', disabled: '已禁用', disconnected: '已断开' };
      return {
        state: status,
        status: status,
        label: labels[status] || status,
        detail: payload.error || '',
        message: payload.error || '',
        stopReason: null,
        can_run: payload.can_run,
        ok: payload.ok !== false,
        configured: payload.configured !== false
      };
    });
  }

  function handlerAlasToggle(opts) {
    var body = (opts && opts.body) || {};
    return apiPost('/api/alas/toggle', {
      config_name: body.config_name || body.config_id,
      device_id: body.device_id,
      action: body.action || 'toggle'
    }).then(function (r) { return requireSuccessful(r, 'ALAS 操作失败'); });
  }

  return {
    // 设备 ↔ ALAS 配置配对（只读）：用户页「选设备自动带出配置 / 选配置自动带出设备」用。
    'alas.configMatches': function () { return apiGet('/api/admin/alas/config-matches'); },
    'alas.configs': handlerAlasConfigs,
    'alas.status': handlerAlasStatus,
    'alas.toggle': handlerAlasToggle,
    'alas.permissions.catalog': function () { return apiGet('/api/admin/alas/permissions'); },
    'alas.catalog': function () { return apiGet('/api/admin/alas/configs'); },
    'alas.overview': handlerAlasOverview,
    'alas.settings.update': handlerAlasSettingsUpdate,
    'alas.config.action': handlerAlasConfigAction,
    'alas.relations.update': handlerAlasRelationUpdate,
    'alas.relations.create': handlerAlasRelationCreate,
    'alas.relations.delete': handlerAlasRelationDelete,
    'alas.relations.bulkUpdate': handlerAlasRelationBulk,
    'alas.connection.check': handlerAlasConnectionCheck,
    'alas.config.status': handlerAlasConfigStatus,
    'alas.grid.status': readAlasStatuses,
    'alas.cached': cachedAlasStates,
    // 仅在管理员明确发起匹配时写入设备绑定。
    'alas.autoBind': function () {
      return apiPost('/api/admin/alas/auto-bind', {}).then(function (payload) { return payload || { ok: true }; });
    },
  };
};

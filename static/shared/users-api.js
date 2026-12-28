'use strict';

// 账户与设备权限页面共用同一套授权读写逻辑。
window.ScrcpyGateUsersApi = function createUsersApi({
    state, apiGet, apiPost, apiPut, apiRequest, requireSuccessful, settingBoolean, userStatusOf, dateStr,
    calendarDaysUntil, expiryEpoch, deviceConnection
}) {

  // Reuse the accounts and devices already returned with their permissions.
  function handlerUsersList() {
    return Promise.all([
      apiGet('/api/admin/permissions'),
      apiGet('/api/admin/alas/permissions'),
      apiGet('/api/admin/alas/configs')
    ]).then(function ([permPayload, alasPayload, configCatalogPayload]) {
      var perms = permPayload.permissions || [];
      var permDevices = permPayload.devices || [];
      var bindings = alasPayload.assignments || [];
      var nameMap = {};
      var refMap = {};
      permDevices.forEach(function (ad) {
        var internalId = ad.id || ad.device_id;
        var publicId = ad.public_id || internalId;
        var name = ad.name || ad.display_name || String(publicId);
        nameMap[name] = { internalId: internalId, publicId: publicId };
        var ref = { internalId: internalId, publicId: publicId, address: ad.address || '', name: name };
        refMap[internalId] = ref;
        refMap[publicId] = ref;
      });
      // Public device payloads intentionally hide the internal ID. Do not join
      // them by display name: duplicate device names are valid and must never
      // change which ADB target a management action affects.
      state.deviceNameMap = nameMap;
      state.deviceRefMap = refMap;
      var deviceCatalog = permDevices.map(function (d) {
        var internalId = d.id || d.device_id;
        var publicId = d.public_id || (refMap[internalId] && refMap[internalId].publicId) || internalId;
        return {
          id: publicId,
          name: d.name || d.display_name || String(publicId),
          model: '—',
          ...deviceConnection(d)
        };
      });
      var configNames = Array.isArray(configCatalogPayload.configs) ? configCatalogPayload.configs.slice() : [];
      bindings.forEach(function (binding) {
        if (configNames.indexOf(binding.config_name) < 0) configNames.push(binding.config_name);
      });
      var configCatalog = configNames.map(function (name) {
        return { id: String(name), name: String(name), online: true };
      });
      var users = (permPayload.users || []).map(function (u) {
        var deviceIds = null;
        var devices = [];
        var devicePermissions = null;
        if (u.role !== 'admin') {
          deviceIds = [];
          devicePermissions = [];
          perms.forEach(function (p) {
            if (p.username !== u.username || !p.can_view) return;
            var ref = refMap[p.device_id] || refMap[p.public_device_id] || null;
            var publicId = p.public_device_id || (ref && ref.publicId) || p.device_id;
            var matchedName = ref && ref.name;
            if (deviceIds.indexOf(publicId) < 0) deviceIds.push(publicId);
            devices.push({ id: publicId, name: matchedName || String(p.device_id), model: '—', online: null });
            devicePermissions.push({ deviceId: publicId, canView: true, canControl: !!p.can_control });
          });
        }
        var configIds = null;
        var configs = [];
        if (u.role !== 'admin') {
          configIds = [];
          bindings.forEach(function (b) {
            if (b.username !== u.username) return;
            if (configIds.indexOf(b.config_name) < 0) configIds.push(b.config_name);
            configs.push({
              id: b.config_name,
              name: b.config_name,
              online: b.can_run === true,
              // 用户页「编辑」里的 ALAS 关联要能回读当前绑的设备与权限。
              deviceId: String(b.device_id || ''),
              canRun: b.can_run === true,
              canEdit: !!b.can_edit,
              isDefault: !!b.is_default
            });
          });
        }
        return {
          id: u.username,
          username: u.username,
          qq: u.qq || '',
          name: u.username,
          displayName: u.username,
          role: u.role,
          enabled: u.enabled !== false,
          passwordReminderPending: settingBoolean(u.password_reminder_pending, false),
          mustChangePassword: settingBoolean(u.must_change_password, false),
          /* 服务端下发的是 0/1（或字符串 "0"/"false"），统一折算成布尔再给页面，
             否则 `0 !== false` 会把「隐藏 ALAS」当成开启。 */
          alasVisible: settingBoolean(
            u.alas_visible !== undefined ? u.alas_visible : u.alasVisible,
            true
          ),
          status: userStatusOf(u),
          expiry: dateStr(u.expires_at),
          expiresAt: dateStr(u.expires_at),
          expirationState: u.expiration_state || 'permanent',
          remainingSeconds: u.remaining_seconds == null ? null : Number(u.remaining_seconds),
          /* 与 users-page.js 的编辑弹窗（expiryDayIndex - todayDayIndex）同一套日历日口径 */
          remainingDays: u.expires_at == null ? null : calendarDaysUntil(u.expires_at),
          lastLoginAt: u.last_login_at || null,
          lastLoginIp: u.last_login_ip || '',
          deviceIds: deviceIds,
          devicePermissions: devicePermissions,
          configIds: configIds,
          devices: devices,
          configs: configs
        };
      });
      return { items: users, users: users, devices: deviceCatalog, configs: configCatalog, total: users.length };
    });
  }

  function handlerUsersCreate(opts) {
    var body = (opts && opts.body) || {};
    var req = {
      username: body.username,
      role: body.role === 'admin' ? 'admin' : 'user',
      must_change_password: body.forcePasswordChange === true
    };
    if (body.qq !== undefined) req.qq = body.qq;
    if (body.password) req.password = body.password;
    if (body.enabled !== undefined) req.enabled = body.enabled !== false;
    if (body.alasVisible !== undefined || body.alas_visible !== undefined) {
      req.alas_visible = (body.alasVisible !== undefined ? body.alasVisible : body.alas_visible) !== false;
    }
    if (body.expiry) req.expires_at = expiryEpoch(body.expiry);
    else req.expires_at = null;
    return apiPut('/api/admin/users', req);
  }

  function handlerUsersUpdate(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var req = { username: params.id || body.username };
    if (body.qq !== undefined) req.qq = body.qq;
    if (body.role !== undefined) req.role = body.role === 'admin' ? 'admin' : 'user';
    if (body.expiry !== undefined) req.expires_at = body.expiry ? expiryEpoch(body.expiry) : null;
    if (body.password) req.password = body.password;
    if (body.enabled !== undefined) req.enabled = body.enabled !== false;
    if (body.alasVisible !== undefined || body.alas_visible !== undefined) {
      req.alas_visible = (body.alasVisible !== undefined ? body.alasVisible : body.alas_visible) !== false;
    }
    return apiPut('/api/admin/users', req);
  }

  function handlerUsersDelete(opts) {
    var params = (opts && opts.params) || {};
    return apiRequest('/api/admin/users/' + encodeURIComponent(params.id || ''), {method:'DELETE', body:opts.body});
  }

  function handlerUsersResetPassword(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    return apiPut('/api/admin/users', {
      username: params.id,
      password: body.password,
      current_password: body.current_password,
      must_change_password: body.forcePasswordChange === true
    }).then(function (r) {
      return r || { ok: true };
    });
  }

  function handlerUsersPasswordReminder(opts) {
    var params = (opts && opts.params) || {};
    return apiPost('/api/admin/users/' + encodeURIComponent(params.id || '') + '/password-reminder', {});
  }
  function handlerDevicePermissionUpdate(opts) {
    var body = (opts && opts.body) || {};
    return apiPut('/api/admin/permissions', {
      username: body.username,
      device_id: body.deviceId || body.device_id,
      enabled: body.enabled !== false,
      can_view: body.canView !== undefined ? !!body.canView : !!body.can_view,
      can_control: body.canControl !== undefined ? !!body.canControl : !!body.can_control
    });
  }

  function handlerDeviceAlasBinding(opts) {
    var body = (opts && opts.body) || {};
    var req = {
      username: body.username,
      config_name: body.configName || body.config_name,
      device_id: body.deviceId || body.device_id,
      enabled: body.enabled !== false,
      can_run: body.canRun === true,
      can_edit: body.canEdit !== undefined ? !!body.canEdit : false,
      grant_view: body.grantView === true,
      confirm_move: body.confirmMove === true
    };
    /* 只有调用方显式指定时才动「默认配置」：设备页从不显示默认，
       以前这里默认 true 会在绑定配置时悄悄改掉用户的默认配置。 */
    if (body.isDefault !== undefined) req.is_default = !!body.isDefault;
    return apiPut('/api/admin/alas/permissions', req);
  }

  // Save device and ALAS grants together, preserving grants added during editing.
  function handlerUsersPermissions(opts) {
    var params = (opts && opts.params) || {};
    var body = (opts && opts.body) || {};
    var username = params.id;
    var method = String((opts && opts.method) || 'GET').toUpperCase();
    if (method === 'PUT') {
      if (Array.isArray(body.devicePermissions) || body.deviceIds !== undefined || body.configIds !== undefined) {
        var requestedDevices = Array.isArray(body.devicePermissions)
          ? body.devicePermissions.map(function (permission) {
            return {
              device_id: permission.deviceId || permission.device_id,
              can_view: permission.canView !== false && permission.can_view !== false,
              can_control: permission.canControl === true || permission.can_control === true
            };
          })
          : (Array.isArray(body.deviceIds) ? body.deviceIds.map(function (deviceId) {
            return { device_id: deviceId, can_view: true, can_control: false };
          }) : []);
        /* 抽屉打开时的快照：不在快照里、但服务端已经存在的授权，是别人在编辑期间
           新建的，不属于本次编辑范围 —— 保留，别让「整体替换」静默删掉它们。 */
        var deviceBaseline = Array.isArray(body.deviceIdsBaseline) ? body.deviceIdsBaseline.map(String) : null;
        var configBaseline = Array.isArray(body.configIdsBaseline) ? body.configIdsBaseline.map(String) : null;
        return Promise.all([
          apiGet('/api/admin/alas/permissions'),
          deviceBaseline ? apiGet('/api/admin/permissions') : Promise.resolve(null)
        ]).then(function (results) {
          var bindings = (results[0] && (results[0].assignments || results[0].bindings)) || [];
          var selected = body.configIds === null ? null : (Array.isArray(body.configIds) ? body.configIds.map(String) : null);
          var names = {};
          bindings.forEach(function (binding) {
            if (binding.username === username) names[String(binding.config_name)] = binding;
          });
          if (selected) selected.forEach(function (name) { if (!names[name]) names[name] = { config_name: name }; });
          var assignments = Object.keys(names).filter(function (name) {
            if (selected === null || selected.indexOf(name) >= 0) return true;
            return !!(configBaseline && configBaseline.indexOf(name) < 0);
          }).map(function (name, index) {
            var binding = names[name] || {};
            return {
              config_name: name,
              device_id: binding.device_id || null,
              can_run: binding.can_run === true,
              can_edit: binding.can_edit === true,
              is_default: binding.is_default === true || (index === 0 && !Object.keys(names).some(function (key) { return names[key].is_default; }))
            };
          });
          var submittedDevices = requestedDevices;
          if (deviceBaseline && results[1]) {
            /* /api/admin/permissions 对「每个普通用户 × 每台设备」都返回一行，没有授权
               记录的行是 assigned=false / can_view=false。这里只想保留「编辑期间别人
               新加的授权」，所以必须同时看 assigned 与 can_view：只按 device_id 判断
               会把整库未授权设备都补成可观看（加一台设备保存后全部设备都被绑定）。 */
            var permissionRows = results[1].permissions || [];
            var publicByRef = {};
            permissionRows.forEach(function (row) {
              var publicId = String(row.public_device_id || '');
              if (!publicId) return;
              publicByRef[String(row.device_id || '')] = publicId;
              publicByRef[publicId] = publicId;
            });
            var inBaseline = function (ref) {
              var normalized = publicByRef[ref] || ref;
              return deviceBaseline.indexOf(ref) >= 0 || deviceBaseline.indexOf(normalized) >= 0;
            };
            var known = {};
            submittedDevices.forEach(function (row) {
              var ref = String(row.device_id || '');
              known[ref] = true;
              known[publicByRef[ref] || ref] = true;
            });
            permissionRows.forEach(function (row) {
              if (row.username !== username) return;
              if (!row.assigned || !row.can_view) return;
              var ref = publicByRef[String(row.device_id || '')] || String(row.public_device_id || row.device_id || '');
              if (!ref || known[ref] || inBaseline(ref)) return;
              submittedDevices.push({ device_id: ref, can_view: true, can_control: !!row.can_control });
              known[ref] = true;
            });
          }
          return apiPut('/api/admin/users/' + encodeURIComponent(username) + '/permissions', {
            device_permissions: submittedDevices,
            alas_assignments: assignments
          }).then(function (payload) { return requireSuccessful(payload, '用户权限保存失败'); });
        });
      }
      return Promise.resolve({ ok: true });
    }
    return apiGet('/api/admin/permissions').then(function (payload) {
      var perms = payload.permissions || [];
      var items = [];
      perms.forEach(function (p) {
        if (p.username !== username) return;
        var ref = state.deviceRefMap[p.device_id] || state.deviceRefMap[p.public_device_id] || {};
        var publicId = p.public_device_id || ref.publicId || p.device_id;
        items.push({
          permission: p.can_control ? 'control' : 'watch',
          device: ref.name || p.device_name || publicId,
          deviceId: publicId,
          canView: !!p.can_view,
          canControl: !!p.can_control
        });
      });
      return { items: items, permissions: items };
    });
  }

  return {
    'users.permissions': handlerUsersPermissions,
    'users.list': handlerUsersList,
    'users.password-reminder': handlerUsersPasswordReminder,
    'users.create': handlerUsersCreate,
    'users.update': handlerUsersUpdate,
    'users.delete': handlerUsersDelete,
    'users.reset-password': handlerUsersResetPassword,
    'devices.permissions.update': handlerDevicePermissionUpdate,
    'devices.alas.bind': handlerDeviceAlasBinding,
  };
};

'use strict';

// 账户与设备权限页面共用同一套授权读写逻辑。
window.ScrcpyGateUsersApi = function createUsersApi({
    state, apiPut, requireSuccessful, settingBoolean, userStatusOf, dateStr, deviceConnection
}) {
  const {calendarDaysUntil} = window.ScrcpyGateSession;
  const {configured} = window.ScrcpyGateApi;

  // Reuse the accounts and devices already returned with their permissions.
  function handlerUsersList() {
    return Promise.all([
      configured('permissions.catalog', {timeout:20000}),
      configured('alas.permissions.catalog', {timeout:20000}),
      configured('alas.catalog', {timeout:20000})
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

  // Save device and ALAS grants together, preserving grants added during editing.
  async function handlerUsersPermissions({params, body}) {
    // Only a complete editor snapshot can replace grants.
    if (!body || !Object.keys(body).length) return {ok:true};
    if (![body.devicePermissions, body.configIds, body.deviceIdsBaseline, body.configIdsBaseline].every(Array.isArray)) {
      throw new Error('访问权限已变更，请重新打开');
    }
    const username = params.id;
    const [alas, devices] = await Promise.all([
      configured('alas.permissions.catalog', {timeout:20000}),
      configured('permissions.catalog', {timeout:20000})
    ]);
    const selected = new Set(body.configIds);
    const original = new Set(body.configIdsBaseline);
    const names = new Map();
    for (const binding of alas.assignments || alas.bindings || []) {
      if (binding.username !== username) continue;
      if (original.has(binding.config_name) && !selected.has(binding.config_name)) continue;
      names.set(binding.config_name, binding);
    }
    for (const name of selected) {
      if (!names.has(name)) names.set(name, {config_name:name});
    }
    const bindings = Array.from(names.values());
    const hasDefault = bindings.some(binding => binding.is_default);
    const assignments = bindings.map((binding, index) => ({
      config_name: binding.config_name,
      device_id: binding.device_id || null,
      can_run: binding.can_run === true,
      can_edit: binding.can_edit === true,
      is_default: binding.is_default === true || (index === 0 && !hasDefault)
    }));

    // The permissions table includes unassigned devices. Keep only new, explicit grants.
    const rows = devices.permissions || [];
    const publicIds = new Map(rows.filter(row => row.public_device_id).map(row => [row.device_id, row.public_device_id]));
    const publicId = id => publicIds.get(id) || id;
    const submitted = body.devicePermissions.map(row => ({
      device_id: row.deviceId, can_view: row.canView !== false, can_control: row.canControl === true
    }));
    const known = new Set(body.deviceIdsBaseline.map(publicId));
    for (const row of submitted) known.add(publicId(row.device_id));
    for (const row of rows) {
      if (row.username !== username || !row.assigned || !row.can_view) continue;
      const id = row.public_device_id || publicId(row.device_id);
      if (!id || known.has(id)) continue;
      submitted.push({device_id:id, can_view:true, can_control:!!row.can_control});
      known.add(id);
    }
    const result = await apiPut('/api/admin/users/' + encodeURIComponent(username) + '/permissions', {
      device_permissions: submitted, alas_assignments: assignments
    });
    return requireSuccessful(result, '用户权限保存失败');
  }

  return {
    'users.permissions': handlerUsersPermissions,
    'users.list': handlerUsersList,
  };
};

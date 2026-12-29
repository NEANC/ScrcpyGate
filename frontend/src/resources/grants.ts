import { ApiError, request } from '../api';
import { t } from '../app';

export interface Binding {
  username: string;
  device_only?: boolean;
  config_name: string;
  device_id: string;
  device_name?: string;
  can_run: boolean;
  can_edit: boolean;
  is_default: boolean;
}

// A config can be shared on one device. Only the row being edited can move.
export function bindingConflict(rows: Binding[], draft: { username: string; config_name: string; device_id: string }, editing: boolean) {
  return rows.find(row =>
    row.config_name.toLowerCase() === draft.config_name.toLowerCase() &&
    (row.username === draft.username ? !editing : row.device_id && draft.device_id && row.device_id !== draft.device_id),
  );
}

export function configDevice(rows: Binding[], name: string) {
  const matches = rows.filter(row => row.config_name.toLowerCase() === name.toLowerCase() && row.device_id);
  return matches.find(row => row.device_only) ?? matches[0];
}

// Retry only the exact request that the administrator reviewed, never the live form.
export async function saveBinding(draft: {
  username: string;
  config_name: string;
  device_id: string;
  can_run: boolean;
  can_edit: boolean;
  grant_view: boolean;
  is_default?: boolean;
}) {
  const { username, config_name, device_id, can_run, can_edit, grant_view, is_default } = draft;
  const body = username
    ? { username, config_name, device_id: device_id || null, can_run, can_edit, grant_view, is_default }
    : { device_only: true, config_name, device_id, enabled: true };
  const send = (confirm_move: boolean) => request<{ ok: boolean }>('/api/admin/alas/permissions', {
    method: 'PUT', body: { ...body, confirm_move }, timeout: 22000,
  });
  try {
    return await send(false);
  } catch (reason) {
    if (!(reason instanceof ApiError) || reason.status !== 409) throw reason;
    if (reason.payload.detail === 'alas_config_device_conflict')
      throw new Error(t('共享配置必须关联同一台设备。', 'Shared configs must use the same device.'));
    if (reason.payload.detail === 'device_view_permission_required')
      throw new Error(t('请先授予设备观看权限。', 'Grant device view access first.'));
    if ((reason.payload.detail as { code?: string } | undefined)?.code !== 'alas_binding_move_confirm') throw reason;
    if (!window.confirm(t(`「${config_name}」已绑定其他设备，确认移动关联？`, `Move “${config_name}” from the previous device?`))) return;
    return send(true);
  }
}

export function removeBinding({ username, config_name, device_id, device_only }: Binding) {
  const message = device_only
    ? t(`确定解除「${config_name}」的设备关联？已有用户授权会保留。`, `Unlink “${config_name}” from this device? Existing user grants will remain.`)
    : t(`确定解除「${config_name}」与 ${username} 的关联？`, `Remove “${config_name}” from ${username}?`);
  if (!window.confirm(message)) return;
  return request<{ ok: boolean }>('/api/admin/alas/permissions', {
    method: 'PUT',
    body: device_only
      ? { device_only: true, config_name, device_id, enabled: false }
      : { username, config_name, enabled: false },
  });
}

import { t } from '../app';

export interface MirrorDevice {
  id: string;
  name: string;
  state: string;
  online: boolean;
  permission: boolean;
  canControl: boolean;
  viewers: number;
  controller: string;
}

export interface Instance {
  config_name: string;
  device_id: string;
  device_name?: string;
  is_default?: boolean;
  status?: string;
  task?: string;
  checked_at?: number;
}

// The server marks expired samples unknown before returning its cached overview.
export function alasStatus(status = 'unknown') {
  const labels: Record<string, string> = {
    running: t('运行中', 'Running'),
    stopped: t('已停止', 'Stopped'),
    idle: t('空闲', 'Idle'),
    starting: t('启动中', 'Starting'),
    stopping: t('停止中', 'Stopping'),
    error: t('异常', 'Error'),
    waiting: t('等待中', 'Waiting'),
    unknown: t('未知', 'Unknown'),
    unbound: t('未绑定', 'Unbound'),
    disconnected: t('连接中断', 'Disconnected'),
    disabled: t('已禁用', 'Disabled'),
  };
  return labels[status] ?? status;
}

export type Layout = 'single' | 'grid' | 'split' | 'alas';

// Read only public device IDs, including on administrator accounts.
export function normalizeDevice(value: Record<string, unknown>): MirrorDevice {
  const raw = String(value.adb_state ?? value.state ?? value.status ?? '');
  const live = value.session as { viewer_count: number; control_lock?: { username: string } } | null;
  const online = value.adb_ok ?? value.online ?? ['device', 'ready', 'connected', 'online'].includes(raw);
  return {
    id: String(value.id ?? ''),
    name: String(value.name || value.display_name || value.id),
    state: value.enabled === false ? 'disabled' : raw,
    online: value.enabled !== false && online === true,
    permission: value.can_view !== false,
    canControl: value.can_control !== false,
    viewers: Number(live?.viewer_count ?? 0),
    controller: live?.control_lock?.username ?? '',
  };
}

// Explain ADB authorization separately from a failed network connection.
export function deviceStatus(device: Pick<MirrorDevice, 'state' | 'online'>) {
  if (device.online) return t('在线', 'Online');
  const labels: Record<string, string> = {
    unauthorized: t('等待设备授权', 'Authorization required'),
    network_unreachable: t('网络不可达', 'Network unreachable'),
    disabled: t('已停用', 'Disabled'),
    connecting: t('正在连接', 'Connecting'),
    unknown: t('正在检测', 'Checking'),
  };
  return labels[device.state] || t('离线', 'Offline');
}

// Keep requested devices that remain in the authorized snapshot.
export function selectVisibleDevices(selected: string[], visible: string[]) {
  const allowed = new Set(visible);
  return [...new Set(selected)].filter((id) => allowed.has(id));
}

// Control always needs the viewing grant too.
export function canControlDevice(device: MirrorDevice) {
  return device.online && device.permission && device.canControl;
}

// Choose the column count with the largest visible screen area after fitting each source.
export function gridColumns(width: number, height: number, ratios: number[], zoom: number) {
  if (!ratios.length) return 1;
  if (zoom) return Math.max(1, Math.min(ratios.length, Math.floor((width + 12) / (zoom + 12))));
  let columns = 1,
    best = 0;
  const max = Math.min(ratios.length, Math.max(1, Math.floor((width + 12) / 178)));
  for (let count = 1; count <= max; count++) {
    const w = (width + 12) / count - 12;
    const h = Math.max(128, (height + 12) / Math.ceil(ratios.length / count) - 110);
    const area = ratios.reduce((sum, r) => sum + Math.min((w * w) / r, h * h * r), 0);
    if (area > best) {
      columns = count;
      best = area;
    }
  }
  return columns;
}

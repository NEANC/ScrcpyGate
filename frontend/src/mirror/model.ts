import { t } from '../app';

export interface MirrorDevice {
  id: string;
  name: string;
  state: string;
  online: boolean;
  framebus?: boolean;
  framebusReady?: boolean;
  videoSource?: 'framebus' | 'scrcpy';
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
    paused: t('已暂停', 'Paused'),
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

// A device can have multiple bound instances. Surface failures ahead of ongoing work.
export function previewStatuses(configs: Instance[]) {
  const devices = new Map<string, { status: string; details: string[] }>();
  const priorities: Record<string, number> = {
    error: 5, disconnected: 5, missing: 5, running: 4, updating: 3, starting: 3, stopping: 3,
    paused: 2, waiting: 2, idle: 2, unknown: 1,
  };
  for (const { device_id, config_name, status = 'unknown' } of configs) {
    if (!device_id) continue;
    const entry = devices.get(device_id) ?? { status, details: [] as string[] };
    if ((priorities[status] ?? 0) > (priorities[entry.status] ?? 0)) entry.status = status;
    entry.details.push(config_name + ' · ' + alasStatus(status));
    devices.set(device_id, entry);
  }
  return devices;
}

export type Layout = 'single' | 'grid' | 'split' | 'alas';

// Read only public device IDs, including on administrator accounts.
export function normalizeDevice(value: Record<string, unknown>): MirrorDevice {
  const raw = String(value.adb_state ?? value.state ?? value.status ?? '');
  const live = value.session as { video_source?: string; viewer_count: number; control_lock?: { username: string } } | null;
  const source = live?.video_source ?? value.video_source;
  const localReady = value.framebus === true && source === 'framebus' && (live?.video_source === 'framebus' || value.framebus_ready === true);
  const online = value.adb_ok ?? value.online ?? ['device', 'ready', 'connected', 'online'].includes(raw);
  return {
    id: String(value.id ?? ''),
    name: String(value.name || value.display_name || value.id),
    state: value.enabled === false ? 'disabled' : raw,
    online: value.enabled !== false && (online === true || localReady),
    ...(localReady ? { framebusReady: true } : {}),
    ...(value.framebus === true ? { framebus: true } : {}),
    ...(value.framebus === true && (source === 'framebus' || source === 'scrcpy') ? { videoSource: source } : {}),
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

export type Orientation = 'device' | 'portrait' | 'landscape' | 'auto';

// Only rotate automatically when a landscape source gains significant area in a tall viewport.
export function displayAngle(direction: Orientation, source: number, viewport: number) {
  if (direction === 'portrait') return source > 1 ? 90 : 0;
  if (direction === 'landscape') return source < 1 ? 90 : 0;
  if (direction !== 'auto' || source <= 1 || viewport >= 1) return 0;
  return Math.min(source, 1 / viewport) ** 2 > 1.2 ? 90 : 0;
}

// Compact headers and icon-only actions still fit when a full-size column would force scrolling.
export const minTileWidth = 128;
export const tileHeader = 28;
export const tileSpacing = 15; // Padding and borders (10px) plus the gap above the picture (5px).

// Manual previews use the long edge for scale, so rotating a phone swaps its dimensions.
export function pictureBox(width: number, ratio: number, zoom: number, chrome: number, inset: number, rowHeight = Infinity) {
  const requested = zoom ? 1280 * zoom / 100 * Math.min(1, ratio) : Infinity;
  const picture = Math.min(requested, (rowHeight - chrome) * ratio);
  const card = Math.floor(Math.min(width, Math.max(minTileWidth, picture + inset)));
  const height = Math.max(1, Math.floor((card - inset) / ratio));
  return { width: card, height: Math.min(rowHeight, height + chrome) };
}

// Keep fractional pixels so the last visible row reaches the bottom of the pane.
export function linkedRowHeight(height: number, count: number, gap: number, maxRows = 4) {
  const rows = Math.min(maxRows, Math.max(1, count));
  return Math.max(96, (height + gap) / rows - gap);
}

// Each column accommodates its widest screen. Maximize the common picture height, not the card area.
export function fitGrid(width: number, height: number, ratios: number[], gap = 12, chrome = tileHeader + tileSpacing, inset = 10) {
  const limit = Math.max(1, Math.min(ratios.length, Math.floor((width + gap) / (minTileWidth + gap))));
  const minHeight = ratios.reduce((min, r) => Math.max(min, 44 / r), 44);
  let best = 0;
  let widths: number[] = [];
  for (let n = 1; n <= limit && ratios.length; n++) {
    const rows = Math.ceil(ratios.length / n);
    const available = (height + gap) / rows - gap - chrome;
    if (available < minHeight || available <= best) continue;
    const columns = Array<number>(n).fill(0);
    ratios.forEach((r, i) => { columns[i % n] = Math.max(columns[i % n], r); });
    let space = width - (n - 1) * gap - n * inset;
    const minWidth = Math.min(158 - inset, space / n);
    let sum = columns.reduce((a, b) => a + b, 0);
    // Freeze undersized columns at their minimum, then redistribute the remaining width.
    const sorted = [...columns].sort((a, b) => a - b);
    for (let i = 0; i < n - 1; i++) {
      const r = sorted[i];
      if (r * space >= minWidth * sum) break;
      space -= minWidth;
      sum -= r;
    }
    const size = Math.min(available, space / sum);
    if (size < minHeight || size <= best) continue;
    best = size;
    widths = columns.map(r => Math.max(minWidth, r * size) + inset);
  }
  // With too little height, balance the rows and let the workspace scroll vertically.
  if (!widths.length) {
    const count = !ratios.length ? limit : Math.ceil(ratios.length / Math.ceil(ratios.length / limit));
    widths = Array(count).fill((width + gap) / count - gap);
  }
  return { widths, height: best };
}

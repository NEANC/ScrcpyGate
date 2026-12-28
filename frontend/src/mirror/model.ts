export interface MirrorDevice {
  id: string
  name: string
  model: string
  online: boolean | null
  permission: boolean
  canControl: boolean
  viewers: number
  controller: string
  alas: string
}

/** Normalizes the device list fields used by the workbench. */
export function normalizeDevice(value: Record<string, unknown>): MirrorDevice {
  const raw = String(value.status ?? value.state ?? value.health ?? '').toLowerCase()
  const online = typeof value.online === 'boolean'
    ? value.online
    : ['online', 'healthy', 'connected', 'running', 'ready', 'ok'].includes(raw)
      ? true
      : ['offline', 'disconnected', 'unreachable', 'error', 'failed', 'disabled'].includes(raw)
        ? false
        : null
  return {
    id: String(value.id ?? ''),
    name: String(value.name ?? value.displayName ?? value.serial ?? value.id ?? '未知设备'),
    model: String(value.model ?? value.product ?? '未知型号'),
    online: value.enabled === false ? false : online,
    permission: value.can_view !== false && value.canView !== false && value.permission !== false && value.noPermission !== true,
    canControl: value.can_control !== false && value.canControl !== false,
    viewers: Number(value.viewerCount ?? value.viewers ?? 0),
    controller: String(value.controllerName ?? value.controller ?? ''),
    alas: String(value.alasStatus ?? (typeof value.alas === 'object' && value.alas ? (value.alas as Record<string, unknown>).status : '') ?? '未加载'),
  }
}

/** Keeps requested device IDs that still exist, preserving their visible order. */
export function selectVisibleDevices(selected: string[], visible: string[]): string[] {
  const allowed = new Set(visible)
  return [...new Set(selected)].filter((id) => allowed.has(id))
}

/** Returns whether this device is eligible to request control. */
export function canControlDevice(device: MirrorDevice): boolean {
  return device.online === true && device.permission && device.canControl
}

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowReactive, watch } from 'vue';
import {
  Activity,
  Check,
  Eye,
  Grid2X2,
  Grip,
  Move,
  LayoutGrid,
  PanelsTopLeft,
  ListChecks,
  Link2,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  Monitor,
  MousePointer2,
  Play,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Square,
  Shield,
  ShieldCheck,
} from '@lucide/vue';
import { ApiError, request } from '../api';
import { errorText, nativeClient, preference, session, t, toast } from '../app';
import Account from '../components/Account.vue';
import Dialog from '../components/Dialog.vue';
import Notifications from '../components/Notifications.vue';
import Preferences from '../components/Preferences.vue';
import QualityPanel from './QualityPanel.vue';
import AlasPanel from './AlasPanel.vue';
import AlasTools from './AlasTools.vue';
import DeviceSidebar from './DeviceSidebar.vue';
import Divider from './Divider.vue';
import ViewerTile from './ViewerTile.vue';
import { arrange, type Arrangement } from './arrange';
import { layoutMemory, previewZoom } from './layoutMemory';
import {
  pictureBox,
  linkedRowHeight,
  minTileWidth,
  tileHeader,
  tileSpacing,
  type Orientation,
  alasStatus,
  normalizeDevice,
  previewStatuses,
  selectVisibleDevices,
  deviceStatus,
  type Instance,
  type MirrorDevice,
  type Layout,
} from './model';
import { setTargets, type Viewer, type ViewerState } from '../media';

interface Snapshot {
  devices: Record<string, unknown>[];
  workbench_features?: Record<string, boolean>;
  workbench_layout?: { level1: string[]; level2: string[] };
  workbench_alas_visible: boolean;
  alas_enabled: boolean;
  quality?: { selected_preset_name: string };
  user?: typeof session;
}
const initialQuery = new URLSearchParams(location.search);
const client = nativeClient();
const initialDevice = initialQuery.get('device');
let initialAlas = initialQuery.get('alas');
const viewportWidth = ref(window.innerWidth);
const narrow = computed(() => viewportWidth.value <= 900);
const phone = layoutMemory(session.username, 'phone');
const desktop = layoutMemory(session.username, 'desktop');
const prefs = computed(() => narrow.value ? phone : desktop);
let restore = !initialDevice && !initialAlas;
const mode = ref<Layout>('single');
const devices = ref<MirrorDevice[]>([]),
  selected = ref(initialDevice || ''),
  linked = ref<string[]>([]);
const loading = ref(false),
  failure = ref(''),
  snapshot = ref<Snapshot>();
const sidebarOpen = ref(false),
  accountOpen = ref(false),
  qualityOpen = ref(false),
  preferencesOpen = ref(false);
const configs = ref<Instance[]>([]),
  current = ref(''),
  runtimeDevice = ref(''),
  configError = ref('');
const sideKey = 'scrcpygate-sidebar-width:' + session.username;
const side = ref(Math.min(440, Math.max(205, Number(preference(sideKey)) || 248)));
const stacked = ref(false),
  panes = ref<HTMLElement>();
const axis = computed(() => (stacked.value ? 'height' : 'width'));
const zoom = computed(() => prefs.value.zoom);
const automatic = computed({
  get: () => prefs.value.automatic,
  set: (value: boolean) => {
    prefs.value.automatic = value;
    rememberView();
  },
});
const fps = ref(Number(preference('scrcpygate-grid-fps')) || 1);
const watchAuto = ref(preference('scrcpygate-watch-auto-control') === '1');
const rtcWebCodecs = ref(preference('scrcpygate-rtc-webcodecs') === '1');
watch(rtcWebCodecs, value => preference('scrcpygate-rtc-webcodecs', value ? '1' : '0'));
const fullscreenAuto = ref(preference('scrcpygate-fullscreen-auto-control') !== '0');
const viewers = shallowReactive(new Map<string, Viewer>());
const owned = ref(new Set<string>()),
  states = ref(new Map<string, ViewerState>()),
  ratios = ref(new Map<string, number>());
const busy = ref(false),
  controlMode = ref(false),
  targets = ref(new Set<string>()),
  targetDraft = ref<Set<string>>();
const syncing = computed(() => targets.value.size >= 2);
const syncNotice = computed(() => devices.value.some(d => targets.value.has(d.id) && d.videoSource === 'framebus')
  ? t('FrameBus 仅同步触控和按键', 'FrameBus syncs only touch and keys')
  : t('操作和粘贴内容将同步', 'Input and pasted text are shared'));
const targetNames = computed(() => devices.value.filter(d => d.online && targets.value.has(d.id)).map(d => d.name));
const syncLabel = computed(() => syncing.value
  ? t('同步 ' + targets.value.size + ' 台', 'Sync ' + targets.value.size)
  : t('同步控制', 'Sync control'));
const workspace = ref<HTMLElement>(),
  bounds = ref({ width: 1000, height: 720 });
const sessionDevice = computed(() => devices.value.find((d) => d.id === selected.value));
const isSplit = computed(() => mode.value === 'split');
const isGrid = computed(() => mode.value === 'grid');
const previews = computed(
  () => isGrid.value || (isSplit.value && session.is_admin && (linked.value.length !== 1 || !keepLive.value)),
);
const keepLive = ref(false);
const features = computed(() => snapshot.value?.workbench_features || {});
const visibleAlas = computed(
  () => !!(snapshot.value?.alas_enabled && snapshot.value.workbench_alas_visible && session.alas_visible),
);
const selectedConfig = computed(() => configs.value.find((c) => c.config_name === current.value));
const scope = computed(() => (session.is_admin ? '' : selected.value));
const activeId = computed(() => selectedConfig.value?.device_id || scope.value);
const visibleTiles = computed(() => {
  if (isGrid.value) {
    const order = prefs.value.gridOrder;
    if (!order.length) return devices.value;
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...devices.value].sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length));
  }
  if (isSplit.value && session.is_admin)
    return linked.value.map((id) => devices.value.find((d) => d.id === id)).filter((d): d is MirrorDevice => !!d);
  return sessionDevice.value ? [sessionDevice.value] : [];
});
const compactSync = computed(() => narrow.value || (isSplit.value && viewportWidth.value < 1840));
const touch = window.matchMedia?.('(pointer: coarse)').matches;
const directionKey = computed(() => previews.value ? 'gridDirection' : 'singleDirection');
const orientation = computed({
  get: () => prefs.value[directionKey.value] || (client?.landscape ? 'landscape' : narrow.value || touch ? 'portrait' : 'auto'),
  set(value: Orientation) {
    prefs.value[directionKey.value] = value;
    rememberView();
  },
});
// Idle viewers retain their last measured orientation.
const portrait = computed(() => orientation.value === 'portrait');
const aspects = computed(() => visibleTiles.value.map(d =>
  ratios.value.get(d.id) || (portrait.value ? 9 / 16 : 16 / 9),
));
const headerLabel = computed(() => prefs.value.hideHeaders
  ? t('显示设备栏', 'Show device headers') : t('隐藏设备栏', 'Hide device headers'));
const inset = computed(() => prefs.value.hideHeaders ? 2 : 10);
const paging = computed(() => !automatic.value && isSplit.value && previews.value && narrow.value && stacked.value);
const gap = computed(() => narrow.value ? 8 : 12);
const headerHeight = computed(() => viewportWidth.value <= 720 || touch ? 36 : tileHeader);
const chrome = computed(() => prefs.value.hideHeaders ? 2 : headerHeight.value + tileSpacing);
const paneSize = ref({ width: window.innerWidth - side.value, height: window.innerHeight });
const autoGrid = computed(() => previews.value && automatic.value);
const layoutKey = computed(() => isSplit.value ? 'splitLayout' : 'gridLayout');
const arrangement = computed({
  get: () => prefs.value[layoutKey.value],
  set: (value: Arrangement) => { prefs.value[layoutKey.value] = value; },
});
const editing = ref(false);
const picking = ref('');
const hovering = ref('');
function finishMoving() {
  editing.value = false;
  picking.value = hovering.value = '';
}
watch([mode, automatic, arrangement], finishMoving);
watch(visibleTiles, tiles => {
  if (tiles.length < 2) finishMoving();
  else if (!tiles.some(d => d.id === picking.value)) picking.value = hovering.value = '';
});
function swap(from: string, to: string) {
  const ids = visibleTiles.value.map(d => d.id);
  const a = ids.indexOf(from), b = ids.indexOf(to);
  picking.value = hovering.value = '';
  if (a < 0 || b < 0 || a === b) return;
  [ids[a], ids[b]] = [ids[b], ids[a]];
  if (isGrid.value) prefs.value.gridOrder = ids;
  else linked.value = ids;
  rememberView();
}
function toggleMoving() {
  if (editing.value) return finishMoving();
  for (const v of viewers.values()) v.cancelInput?.();
  editing.value = true;
}
function pick(id: string) {
  if (picking.value) swap(picking.value, id);
  else picking.value = id;
}
function dropTarget(event: PointerEvent) {
  const button = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-place]');
  return button && workspace.value?.contains(button) ? button.dataset.place || '' : '';
}
function beginMove(event: PointerEvent) {
  if (event.isPrimary && event.button === 0) (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}
function trackMove(event: PointerEvent) {
  if ((event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) hovering.value = dropTarget(event);
}
function endMove(event: PointerEvent, id: string) {
  const button = event.currentTarget as HTMLElement;
  if (!button.hasPointerCapture(event.pointerId)) return;
  const target = dropTarget(event);
  hovering.value = '';
  if (target && target !== id) swap(id, target);
  else if (target) pick(id);
}
// Use the same four-row stop even when only part of the column is occupied.
const column = computed(() => {
  if (!isSplit.value || stacked.value) return;
  const count = aspects.value.length;
  const maxRows = !automatic.value && zoom.value === previewZoom.min ? 5 : 4;
  const ratio = count ? Math.max(...aspects.value) : 16 / 9;
  const height = linkedRowHeight(paneSize.value.height - 2 * gap.value, Math.max(4, count), gap.value, maxRows);
  const width = Math.max(minTileWidth, Math.ceil((height - chrome.value) * ratio) + inset.value);
  return { width, height, ratio, full: count >= 4 && !autoGrid.value };
});
const grid = computed(() => {
  // The normal desktop divider stop always has room for a single column of four.
  // Keep the selected layout so widening the pane restores it immediately.
  const fourRows = column.value && aspects.value.length === 4 && division.value <= splitMin.value + 1;
  return arrange(bounds.value.width, bounds.value.height, aspects.value, fourRows ? 1 : arrangement.value,
    gap.value, chrome.value, inset.value);
});
const boxes = computed(() => {
  if (!previews.value || paging.value) return [];
  if (autoGrid.value) return grid.value.boxes;
  const fit = column.value;
  if (fit) {
    const width = division.value - 2 * gap.value;
    const height = fit.height + Math.max(0, width - fit.width) / fit.ratio;
    return aspects.value.map(() => ({ width, height }));
  }
  return aspects.value.map(ratio =>
    pictureBox(bounds.value.width, ratio, zoom.value, chrome.value, inset.value));
});
const tileStyles = computed(() => {
  if (!previews.value) return;
  const common = { '--tile-header': headerHeight.value + 'px' };
  if (!autoGrid.value) {
    if (column.value || !isSplit.value || boxes.value.length <= 4) return common;
    const firstFour = boxes.value.slice(0, 4).reduce((sum, box) => sum + box.height, 3 * gap.value);
    return { ...common, maxHeight: firstFour + 'px' };
  }
  const { columns, rows, gap: spacing, top, boxes: fitted, trackWidth, trackHeight } = grid.value;
  const firstRow = top ? fitted[0].height + 'px ' : '';
  return {
    ...common,
    gap: spacing + 'px',
    gridTemplateRows: firstRow + 'repeat(' + (rows - Number(!!top)) + ', ' + trackHeight + 'px)',
    gridTemplateColumns: 'repeat(' + columns + ', ' + trackWidth + 'px)',
  };
});
const cards = computed(() => visibleTiles.value.map((device, index) => {
  const box = boxes.value[index];
  const large = autoGrid.value && !!grid.value.top && index === 0;
  const width = box?.width ?? bounds.value.width;
  const style = box ? { width: box.width + 'px', height: box.height + 'px',
    gridColumn: large ? '1 / -1' : undefined } : undefined;
  return { device, narrow: width < 200, style };
}));

// The handle stays inside the viewport even when ALAS is completely folded.
const folded = computed(() => isSplit.value && prefs.value.alasCollapsed);
const splitMax = computed(() => Math.max(0, paneSize.value[axis.value] - (stacked.value ? 14 : 12)));
// Both ends of the snap zone must be reachable with a 16px arrow-key step.
const snap = 12;
const openLimit = computed(() => Math.max(0, splitMax.value - 2 * snap));
const splitMin = computed(() => {
  if (!stacked.value) return Math.min(openLimit.value, (column.value?.width ?? minTileWidth) + 2 * gap.value);
  const { width, height } = paneSize.value;
  // One full-width landscape picture is the upward stop. Keep space for the editor on short screens.
  const frame = paging.value ? pictureBox(width - 8, 16 / 9, 0, chrome.value, inset.value).height + 8
    : Math.ceil((width - 16) * 9 / 16) + 16;
  return Math.min(openLimit.value, frame, Math.max(108, height - 164));
});
const suggestedSplit = computed(() => {
  const { width, height } = paneSize.value;
  if (stacked.value) {
    if (!paging.value) return Math.round((height - 8) / 2);
    const ratio = aspects.value.length ? Math.min(...aspects.value) : 16 / 9;
    const box = pictureBox(width - 8, ratio, zoom.value, chrome.value, inset.value);
    return Math.max(splitMin.value, Math.min(height - 164, box.height + 8));
  }
  if (autoGrid.value) return Math.round(width * 0.48);
  if (column.value?.full) return splitMin.value;
  if (!previews.value) return Math.round(width * 0.46);
  if (!aspects.value.length) return Math.round(width * 0.32);
  const padding = 2 * gap.value;
  const limit = linkedRowHeight(height - padding, aspects.value.length, gap.value);
  const ratio = Math.max(...aspects.value);
  const box = pictureBox(width / 2, ratio, zoom.value, chrome.value, inset.value, limit);
  return box.width + padding;
});
const division = computed({
  get: () => {
    if (folded.value) return splitMax.value;
    const ratio = prefs.value[axis.value];
    const size = column.value?.full ? desktop.columnWidth ?? splitMin.value
      : ratio ? Math.round(ratio * paneSize.value[axis.value]) : suggestedSplit.value;
    return Math.min(openLimit.value, Math.max(splitMin.value, size));
  },
  set: (value: number) => {
    prefs.value.alasCollapsed = value >= splitMax.value - snap;
    if (folded.value) return;
    const total = paneSize.value[axis.value];
    if (column.value?.full) desktop.columnWidth = value > splitMin.value ? value : undefined;
    else if (total > 0) prefs.value[axis.value] = value / total;
    rememberView();
  },
});

function resizePreview(event: Event) {
  automatic.value = false;
  prefs.value.zoom = Number((event.target as HTMLInputElement).value);
  if (!column.value || folded.value) return;
  const padding = 2 * gap.value;
  const card = pictureBox(openLimit.value - padding, column.value.ratio, zoom.value, chrome.value, inset.value);
  division.value = zoom.value === previewZoom.min ? splitMin.value : Math.max(splitMin.value, card.width + padding);
}

function toggleHeaders() {
  const atStop = division.value === splitMin.value;
  prefs.value.hideHeaders = !prefs.value.hideHeaders;
  if (column.value?.full) desktop.columnWidth = undefined;
  else if (isSplit.value && atStop) division.value = splitMin.value;
}

const showEditor = computed(() => visibleAlas.value && (isSplit.value || mode.value === 'alas'));
const alasScaleKey = 'scrcpygate-alas-scale:' + session.username;
const savedScale = Number(preference(alasScaleKey));
const alasZoom = ref(savedScale >= 50 && savedScale <= 150 && savedScale % 5 === 0 ? savedScale : 100);
watch(alasZoom, value => preference(alasScaleKey, String(value)));
const liveIds = computed(() =>
  [...states.value].filter(([, s]) => ['starting', 'playing', 'retrying'].includes(s)).map(([id]) => id),
);
const primary = computed(() =>
  filter(
    snapshot.value?.workbench_layout?.level1 ?? [
      'watch',
      'acquire',
      '@alas',
      'nav',
      'keyboard',
      'fullscreen',
      'rotate',
      'more',
    ],
  ),
);
const secondary = computed(() =>
  filter(snapshot.value?.workbench_layout?.level2 ?? ['shot', 'text_input', 'reset_view']),
);
const canWatch = computed(() => primary.value.includes('watch') || secondary.value.includes('watch'));
const canAcquire = computed(() => primary.value.includes('acquire') || secondary.value.includes('acquire'));
let timer = 0,
  revision = 0,
  catalogGeneration = 0;
let observe: ResizeObserver | undefined;
const pendingCounts = new Map<string, number>();
const pendingDisabled = new Set<string>();

const collapsed = computed({
  get: () => !narrow.value && desktop.collapsed,
  set: (value: boolean) => { if (!narrow.value) desktop.collapsed = value; },
});
const measurements = ref('');
const inspecting = ref(false);
const cardStatuses = computed(() =>
  previews.value && session.is_admin && visibleAlas.value && !configError.value &&
  features.value.status !== false && features.value.status_alas !== false
    ? previewStatuses(configs.value) : undefined,
);
const boundStatus = computed(() =>
  features.value.status_alas !== false && selectedConfig.value?.device_id === selected.value
    ? selectedConfig.value.status : undefined,
);
const controller = computed(() => {
  if (owned.value.has(selected.value)) return t('我 · 控制中', 'In control');
  if (sessionDevice.value?.controller) return sessionDevice.value.controller;
  return sessionDevice.value?.canControl && sessionDevice.value.online && canAcquire.value
    ? t('空闲（可获取）', 'Available') : t('仅观看', 'View only');
});

function reload() {
  void refresh();
  void instances(false, true);
}

function closeSidebar() {
  collapsed.value = !sidebarOpen.value;
  sidebarOpen.value = false;
}

function showAlasSettings() {
  sidebarOpen.value = false;
  if (selected.value) runtimeDevice.value = selected.value;
  else if (session.is_admin) location.assign('/alas');
  else toast(t('请先选择设备', 'Select a device first'));
}

// Menu switches are applied to both levels, including the ALAS anchor.
function filter(items: string[]) {
  return items.filter((id) => features.value[id] !== false && (id !== '@alas' || visibleAlas.value));
}

// One inventory read covers all visible devices, active sessions, permissions and layout.
async function refresh() {
  if (loading.value) return;
  const stamp = ++revision;
  loading.value = true;
  pendingCounts.clear();
  pendingDisabled.clear();
  try {
    const data = await request<Snapshot>('/api/workbench/snapshot');
    if (stamp !== revision) return;
    if (data.user && (data.user.username !== session.username || data.user.created_at !== session.created_at || data.user.is_admin !== session.is_admin)) {
      document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
      return;
    }
    if (data.user) session.alas_visible = data.user.alas_visible;
    snapshot.value = data;
    devices.value = data.devices.map(normalizeDevice)
      .filter(d => d.id && d.permission && d.state !== 'disabled' && !pendingDisabled.has(d.id));
    for (const d of devices.value) d.viewers = pendingCounts.get(d.id) ?? d.viewers;
    const ids = devices.value.map((d) => d.id);
    // Restore once, after the first authorized snapshot. Explicit device links take precedence.
    if (restore) {
      restore = false;
      const saved = prefs.value;
      if (ids.includes(saved.selected)) selected.value = saved.selected;
      if (saved.mode === 'grid' && session.is_admin) mode.value = 'grid';
      if (visibleAlas.value && (saved.mode === 'split' || saved.mode === 'alas')) {
        mode.value = saved.mode;
        if (isSplit.value && session.is_admin) linked.value = saved.linked;
      }
    }
    linked.value = selectVisibleDevices(linked.value, ids);
    if (!ids.includes(runtimeDevice.value)) runtimeDevice.value = '';
    if (!ids.includes(selected.value)) selected.value = ids[0] || '';
    failure.value = '';
  } catch (e) {
    if (stamp !== revision) return;
    failure.value = errorText(e);
    if (e instanceof ApiError && [401, 403].includes(e.status)) {
      snapshot.value = undefined;
      devices.value = [];
      linked.value = [];
    }
  } finally {
    if (stamp === revision) loading.value = false;
  }
}

// Probe all instances on initial admin entry and explicit refresh only.
async function catalogue(probe: boolean) {
  if (!session.is_admin)
    return request<{ configs: Instance[]; default_config: string }>('/api/alas/configs', {
      query: { device_id: scope.value },
    });
  type Row = Omit<Instance, 'config_name'> & { config: string };
  const data = await request<{ enabled: boolean; config_statuses: Row[]; catalog_error?: string }>(
    '/api/admin/overview/alas',
    { query: { runtime: probe ? 1 : undefined } },
  );
  if (data.catalog_error) throw new Error(data.catalog_error);
  const rows = data.enabled ? data.config_statuses : [];
  return { configs: rows.map(({ config, ...row }) => ({ ...row, config_name: config })), default_config: '' };
}

// Never ask for a global catalogue on a device-scoped user account.
async function instances(reset = false, probe = reset) {
  const stamp = ++catalogGeneration;
  if (reset) {
    configs.value = [];
    current.value = '';
    runtimeDevice.value = '';
    configError.value = '';
  }
  if (!visibleAlas.value || (!session.is_admin && !scope.value)) return;
  try {
    const data = await catalogue(probe);
    if (stamp !== catalogGeneration) return;
    configs.value = data.configs ?? [];
    // A new window can select only an instance returned for this account and device.
    if (initialAlas) {
      const requested = configs.value.find(item => item.config_name === initialAlas);
      initialAlas = null;
      const url = new URL(location.href);
      url.searchParams.delete('alas');
      history.replaceState(null, '', url);
      if (requested && (session.is_admin || initialDevice === scope.value)) {
        current.value = requested.config_name;
        mode.value = 'alas';
      } else toast(t('没有访问权限', 'Access denied'), 'error');
    }
    if (!selectedConfig.value)
      current.value =
        (showEditor.value && configs.value.find(item => item.config_name === prefs.value.config)?.config_name) ||
        configs.value.find((item) => item.config_name === data.default_config)?.config_name ||
        configs.value[0]?.config_name ||
        '';
    configError.value = '';
  } catch (e) {
    if (stamp !== catalogGeneration) return;
    configError.value = errorText(e);
    if (e instanceof ApiError && [401, 403].includes(e.status)) {
      configs.value = [];
      current.value = '';
      runtimeDevice.value = '';
    }
  }
}

/** 在原同步组内结束手势，之后才替换目标。新增授权不会改变已有选择。 */
function sync(selection?: Set<string>) {
  targetDraft.value = undefined;
  const next = new Set([...(selection ?? [])].filter(id => owned.value.has(id)));
  if (next.size < 2) next.clear();
  if (!next.size && !syncing.value) return;
  for (const id of new Set([...targets.value, ...next])) viewers.get(id)?.cancelInput?.();
  targets.value = next;
  if (syncing.value && compactSync.value) toast(syncNotice.value, 'info');
}

/** 两台可控设备只有一种组合，多台时先确认范围。 */
function toggleSync() {
  if (syncing.value) sync();
  else if (owned.value.size === 2) sync(owned.value);
  else targetDraft.value = new Set(owned.value);
}

// Leaving multi-control releases just the preview leases.
function exitControl() {
  sync();
  controlMode.value = false;
  for (const v of viewers.values()) v.release();
}

// Derive eligibility only from positive control acknowledgements.
function control(id: string, value: boolean) {
  if (value) owned.value.add(id);
  else {
    owned.value.delete(id);
    targetDraft.value?.delete(id);
    if (owned.value.size < 2) targetDraft.value = undefined;
    if (targets.value.has(id)) sync(targets.value);
  }
}

// Forget the exact tile when the group shrinks. The remaining viewers keep their sockets.
function dispose(id: string) {
  control(id, false);
  if (id === selected.value) {
    measurements.value = '';
    inspecting.value = false;
  }
  viewers.delete(id);
  states.value.delete(id);
  ratios.value.delete(id);
}

// Save the view on explicit interaction, never just because the viewport changed.
function rememberView() {
  const saved = prefs.value;
  saved.mode = mode.value;
  saved.selected = selected.value;
  if (isSplit.value && session.is_admin) saved.linked = linked.value;
  if (showEditor.value && current.value) saved.config = current.value;
}

// Keep a playing single viewer when opening its editor. Additions switch to the low-rate grid.
function layout(next: Layout) {
  if ((next === 'grid' && !session.is_admin) || (next === 'split' && !visibleAlas.value)) return;
  if (previews.value && mode.value !== next) exitControl();
  if (next === 'split' && !isSplit.value) {
    keepLive.value = !isGrid.value && liveIds.value.includes(selected.value);
    const active = liveIds.value;
    linked.value = session.is_admin && !active.length
      ? selectVisibleDevices(prefs.value.linked, devices.value.map(d => d.id))
      : [...active];
  }
  if (next === 'single' && isSplit.value && linked.value.length) selected.value = linked.value[0];
  mode.value = next;
  rememberView();
  if (next !== 'single' && location.search) {
    const url = new URL(location.href);
    url.searchParams.delete('device');
    history.replaceState(history.state, '', url);
  }
  runtimeDevice.value = '';
  if (next !== 'split' || !session.is_admin) sidebarOpen.value = false;
}

// Opening an instance must not switch or restart the watched device.
function openConfig(item: Instance) {
  if (!visibleAlas.value) return;
  current.value = item.config_name;
  sidebarOpen.value = false;
  if (folded.value) division.value = suggestedSplit.value;
  if (!showEditor.value) layout('alas');
  else rememberView();
}

// Start only requested and authorized tiles. The gateway caps concurrent previews.
async function start(ids: string[]) {
  busy.value = true;
  try {
    await nextTick();
    const active = [...states.value.values()].filter((s) => !['idle', 'error'].includes(s)).length;
    const wanted = visibleTiles.value.filter(
      (d) => ids.includes(d.id) && d.online && ['idle', 'error'].includes(states.value.get(d.id) || 'idle'),
    );
    await Promise.all(wanted.slice(0, Math.max(0, 12 - active)).map((d) => viewers.get(d.id)?.start()));
    if (wanted.length + active > 12) toast(t('最多同时预览 12 台设备', 'Up to 12 simultaneous previews'));
  } finally {
    busy.value = false;
  }
}

// Remember explicit clicks, not every offline device restored from storage.
// A status event or a refreshed inventory can make several slots ready at once.
const waitingForPreview = shallowReactive(new Set<string>());
watch(() => isSplit.value && canWatch.value && session.is_admin
  ? visibleTiles.value.map(d => [d.id, d.online] as const) : [], items => {
  const ready: string[] = [];
  for (const id of waitingForPreview) {
    const tile = items.find(([key]) => key === id);
    if (tile && !tile[1]) continue;
    waitingForPreview.delete(id);
    if (tile && linked.value.includes(id)) ready.push(id);
  }
  if (ready.length) void start(ready);
}, { flush: 'post' });

// A direct device selection in the linked workspace toggles only that preview.
async function choose(id: string, open = false) {
  const d = devices.value.find((item) => item.id === id);
  if (!d) return;
  if (isSplit.value && session.is_admin && !open) {
    if (linked.value.includes(id)) {
      linked.value = linked.value.filter((x) => x !== id);
      rememberView();
      return;
    }
    // Layout slots are independent of the 12 active stream limit in start().
    if (linked.value.length >= 16) {
      toast(t('预览数量已达上限', 'Preview limit reached'));
      return;
    }
    const restart = keepLive.value;
    keepLive.value = false;
    if (!d.online) waitingForPreview.add(id);
    linked.value = [...linked.value, id];
    rememberView();
    await start(restart ? linked.value : [id]);
    return;
  }
  sidebarOpen.value = false;
  if (open || isGrid.value || mode.value === 'alas') layout('single');
  selected.value = id;
  rememberView();
  const url = new URL(location.href);
  url.searchParams.set('device', id);
  history.replaceState(null, '', url);
  if (d.online && primary.value.concat(secondary.value).includes('watch')) await start([id]);
}

// Stop only this browser's own watchers.
async function stopStreams() {
  waitingForPreview.clear();
  exitControl();
  busy.value = true;
  try {
    await Promise.all(liveIds.value.map((id) => viewers.get(id)?.stop()));
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}

function stopAll() {
  if (confirm(t('停止当前所有投屏？', 'Stop all your streams?'))) void stopStreams();
}

// Native settings can cover an active WebView without triggering pagehide.
function nativeVisibility() {
  if (document.hidden) void stopStreams();
}
if (client) watch(mode, (next) => {
  if (next === 'alas') void stopStreams();
});

// Receive state changes through the single presence socket.
function event({ detail }: CustomEvent) {
  if (detail?.type === 'hello' && detail.sessions) {
    for (const d of devices.value) {
      d.viewers = detail.sessions[d.id]?.viewer_count ?? 0;
      if (loading.value) pendingCounts.set(d.id, d.viewers);
    }
    return;
  }
  // A slow snapshot must not overwrite a count received while it was loading.
  if (detail?.type === 'viewer_count' && loading.value) pendingCounts.set(detail.device_id, detail.viewer_count);
  if (detail?.type === 'device_status' && detail.adb_state === 'disabled') {
    const id = detail.device_id;
    if (loading.value) pendingDisabled.add(id);
    devices.value = devices.value.filter(d => d.id !== id);
    linked.value = linked.value.filter(item => item !== id);
    if (runtimeDevice.value === id) runtimeDevice.value = '';
    if (selected.value === id) selected.value = devices.value[0]?.id ?? '';
    return;
  }
  const d = devices.value.find((item) => item.id === detail?.device_id);
  if (!d) return;
  if (detail.type === 'viewer_count') d.viewers = detail.viewer_count;
  if (detail.type === 'device_status') {
    d.online = detail.adb_state !== 'disabled' && (detail.adb_ok || d.framebusReady === true);
    d.state = detail.adb_state;
  }
  if (detail.type === 'control_lock') d.controller = detail.lock?.username || '';
}

watch([visibleAlas, scope], () => {
  if (!visibleAlas.value && (isSplit.value || mode.value === 'alas')) layout('single');
  void instances(true);
});
watch(selected, () => { measurements.value = ''; inspecting.value = false; });
watch(side, (v) => preference(sideKey, String(v)));
watch(watchAuto, (v) => preference('scrcpygate-watch-auto-control', v ? '1' : '0'));
watch(fullscreenAuto, (v) => preference('scrcpygate-fullscreen-auto-control', v ? '1' : '0'));
watch(fps, async (value) => {
  preference('scrcpygate-grid-fps', String(value));
  if (!previews.value) return;
  const active = [...states.value].filter(([, s]) => s === 'playing').map(([id]) => id);
  exitControl();
  await start(active);
});
onMounted(() => {
  void refresh();
  timer = window.setInterval(() => {
    if (!document.hidden) {
      void refresh();
      if (visibleAlas.value) void instances();
    }
  }, 15000);
  setTargets(() => visibleTiles.value.flatMap(device => {
    if (!device.online || !targets.value.has(device.id)) return [];
    const viewer = viewers.get(device.id);
    return viewer?.owned ? [viewer] : [];
  }));
  document.addEventListener('scrcpygate:event', event as EventListener);
  if (client) {
    document.addEventListener('redawn:hide', stopStreams);
    document.addEventListener('visibilitychange', nativeVisibility);
  }
  if (window.ResizeObserver) {
    observe = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        if (target === panes.value) {
          paneSize.value = { width: contentRect.width, height: contentRect.height };
          stacked.value = contentRect.width < 720;
          viewportWidth.value = window.innerWidth;
        } else if (contentRect.width) bounds.value = { width: contentRect.width, height: contentRect.height };
      }
    });
    observe.observe(workspace.value!);
    observe.observe(panes.value!);
  }
});
onBeforeUnmount(() => {
  revision++;
  catalogGeneration++;
  clearInterval(timer);
  document.removeEventListener('scrcpygate:event', event as EventListener);
  document.removeEventListener('redawn:hide', stopStreams);
  document.removeEventListener('visibilitychange', nativeVisibility);
  observe?.disconnect();
  sync();
  setTargets(() => []);
});
</script>
<template>
  <main
    class="workbench h-dvh overflow-hidden bg-surface"
    :style="{ '--side': side + 'px', '--split': division + 'px' }"
    @keydown.esc="sidebarOpen = false"
  >
    <header class="bar" :class="{ console: previews, linked: isSplit }">
      <div class="identity">
        <button class="btn icon open-side" :class="{ collapsed }" :aria-label="t('展开设备列表', 'Open devices')"
          @click="sidebarOpen = !collapsed; collapsed = false">
          <PanelLeftOpen />
        </button>
        <span class="app-icon"><Monitor /></span>
        <h1>{{ t('投屏工作台', 'Mirror') }}</h1>
        <nav class="views" :aria-label="t('视图布局', 'View layout')">
          <button v-if="session.is_admin" data-layout="grid" :aria-pressed="isGrid"
            :aria-label="t('总控台', 'Console')" @click="layout('grid')">
            <LayoutGrid /><span>{{ t('总控台', 'Console') }}</span>
          </button>
        </nav>
      </div>
      <select v-if="mode !== 'alas' && !(narrow && previews)" class="direction" v-model="orientation" :aria-label="t('画面方向', 'Orientation')">
        <option v-if="!previews" value="auto">{{ t('自动', 'Auto') }}</option>
        <option value="portrait">{{ t('竖屏', 'Portrait') }}</option>
        <option value="landscape">{{ t('横屏', 'Landscape') }}</option>
        <option value="device">{{ narrow ? t('跟随', 'Device') : t('跟随设备', 'Device') }}</option>
      </select>
      <div v-if="previews" class="grid-tools">
        <div v-if="narrow" class="grouped layout-trigger">
          <button v-if="editing" type="button" data-grid="done" :aria-label="t('完成调整', 'Finish moving')" @click="finishMoving">
            <Check />
          </button>
          <button v-else type="button" data-grid="layout" popovertarget="preview-layout" :aria-label="t('布局选项', 'Layout options')">
            <PanelsTopLeft /><span>{{ t('布局', 'Layout') }}</span>
          </button>
        </div>
        <div id="preview-layout" class="grouped sizing" :popover="narrow ? 'auto' : undefined"
          role="group" :aria-label="t('布局选项', 'Layout options')">
          <select v-if="narrow" v-model="orientation" :aria-label="t('画面方向', 'Orientation')">
            <option value="portrait">{{ t('竖屏', 'Portrait') }}</option>
            <option value="landscape">{{ t('横屏', 'Landscape') }}</option>
            <option value="device">{{ t('跟随设备', 'Device') }}</option>
          </select>
          <button :aria-pressed="automatic" :title="t('自动排列', 'Auto fit')" :aria-label="t('自动排列', 'Auto fit')" data-grid="fit" @click="automatic = !automatic">
            <Grid2X2 /><span>{{ t('自动排列', 'Auto fit') }}</span>
          </button>
          <select v-if="automatic" v-model="arrangement" data-grid="arrangement" :aria-label="t('排列布局', 'Preview layout')">
            <option value="auto">{{ t('自适应', 'Best fit') }}</option>
            <option v-for="n in 4" :key="n" :value="n">{{ t('等分 · ' + n + ' 列', 'Equal · ' + n + ' cols') }}{{ visibleTiles.length >= n ? ' × ' + Math.ceil(visibleTiles.length / n) : '' }}</option>
            <option value="focus">{{ visibleTiles.length > 1 ? t('上大下小 · 1大' + (visibleTiles.length - 1) + '小', 'Featured · 1 + ' + (visibleTiles.length - 1)) : t('上大下小', 'Featured') }}</option>
          </select>
          <select v-if="automatic && arrangement === 'focus' && visibleTiles.length > 1"
            class="featured-select" data-grid="featured" :aria-label="t('放大窗口', 'Featured device')"
            :value="visibleTiles[0].id" @change="swap(visibleTiles[0].id, ($event.target as HTMLSelectElement).value)">
            <option v-for="d in visibleTiles" :key="d.id" :value="d.id">{{ d.name }}</option>
          </select>
          <button v-if="visibleTiles.length > 1" data-grid="move" :aria-pressed="editing" @click="toggleMoving"
            :popovertarget="narrow ? 'preview-layout' : undefined" popovertargetaction="hide"
            :aria-label="t('调整窗口', 'Move previews')" :title="t('拖动窗口或依次点选两个窗口交换位置', 'Drag or pick two previews to swap')">
            <Move /><span>{{ editing ? t('完成', 'Done') : t('调整窗口', 'Move') }}</span>
          </button>
          <button data-grid="headers" :aria-pressed="prefs.hideHeaders" :title="headerLabel" :aria-label="headerLabel"
            @click="toggleHeaders">
            <PanelTopOpen v-if="prefs.hideHeaders" /><PanelTopClose v-else />
            <span v-if="narrow">{{ headerLabel }}</span>
          </button>
          <span>{{ t('投屏缩放', 'Preview zoom') }}</span>
          <input class="zoom" type="range" v-bind="previewZoom" :value="zoom"
            :aria-label="t('投屏缩放', 'Preview zoom')" :aria-valuetext="zoom + '%'" @input="resizePreview" />
          <span>{{ narrow ? t('缩放 ', 'Zoom ') : '' }}{{ automatic ? t('自动', 'Auto') : zoom + '%' }}</span>
          <select v-model.number="fps" :aria-label="t('预览帧率', 'Preview rate')">
            <option v-for="n in [1, 2, 5, 10]" :key="n" :value="n">{{ n }} fps</option>
          </select>
        </div>
        <div class="grouped">
          <button v-if="canAcquire" data-grid="control" :aria-pressed="controlMode" :aria-label="t('控制模式', 'Control mode')"
            :title="controlMode ? t('退出控制', 'Release all') : t('控制模式', 'Control mode')" @click="controlMode ? exitControl() : (controlMode = true)">
            <MousePointer2 />
          </button>
          <template v-if="canWatch">
            <button data-grid="start" :disabled="busy || !visibleTiles.length || liveIds.length === visibleTiles.length"
              :aria-label="t('全部预览', 'Start all previews')" :title="t('全部预览', 'Start all previews')" @click="start(visibleTiles.map(d => d.id))"><Play /></button>
            <button :disabled="busy || (!liveIds.length && !waitingForPreview.size)" :aria-label="t('全部停止', 'Stop all')" :title="t('全部停止', 'Stop all')" @click="stopAll"><Square /></button>
          </template>
          <button class="refresh" :disabled="loading" :title="t('刷新设备', 'Refresh devices')" :aria-label="t('刷新设备', 'Refresh devices')" @click="reload">
            <RefreshCw :class="{ spin: loading }" />
          </button>
          <button v-if="controlMode" data-grid="sync" :disabled="owned.size < 2" :aria-pressed="syncing"
            :aria-label="syncLabel" :title="syncLabel" @click="toggleSync">
            <Link2 v-if="!syncing || !compactSync" />
            <template v-if="syncing">{{ viewportWidth < 350 ? t('同步', 'Sync') + targets.size : syncLabel }}</template>
            <template v-else><span>{{ t('同步', 'Sync') }}</span>{{ owned.size }}</template>
          </button>
          <button v-if="syncing && owned.size > 2" data-grid="targets" aria-haspopup="dialog"
            :title="t('选择同步设备', 'Choose devices to sync')" :aria-label="t('选择同步设备', 'Choose devices to sync')"
            @click="targetDraft = new Set(targets)"><ListChecks /></button>
        </div>
        <small v-if="syncing && !compactSync" class="sync-note">{{ syncNotice }}</small>
      </div>
      <div v-else-if="mode === 'alas'" class="truncate current">ALAS · {{ current }}</div>
      <div v-else-if="sessionDevice && features.status !== false" class="status" role="region" tabindex="0" :aria-label="t('设备状态', 'Device status')">
        <span v-if="features.status_device !== false" class="device">
          <small>{{ t('设备连接', 'Device') }}</small><b>{{ sessionDevice.name }}</b><i :class="{ online: sessionDevice.online }" />{{ deviceStatus(sessionDevice) }}
        </span>
        <span v-if="features.status_control !== false"><small>{{ t('控制权', 'Control') }}</small><Shield />{{ controller }}</span>
        <span v-if="features.status_viewers !== false"><small>{{ t('观看端', 'Viewers') }}</small><Eye />{{ sessionDevice.viewers }}</span>
        <span v-if="boundStatus"><small>ALAS</small><i :class="{ online: boundStatus === 'running' }" />{{ alasStatus(boundStatus) }}</span>
        <span v-if="features.status_quality !== false">
          <small>{{ t('画质', 'Quality') }}</small><b>{{ t(snapshot?.quality?.selected_preset_name || '') }}</b>
          <button v-if="measurements" class="inspect" data-action="diagnostics" aria-haspopup="dialog"
            :title="t('投屏诊断', 'Stream diagnostics')" @click="inspecting = true"><Activity />{{ measurements }}</button>
        </span>
      </div>
      <AlasTools v-if="showEditor && current" v-model="alasZoom"
        v-model:rotated="phone.alasRotated" :mobile="narrow"
        :compact="narrow || (previews && viewportWidth < 1280)" />
      <div class="utilities">
        <Preferences v-if="!preferencesOpen" expanded />
        <a v-if="session.is_admin" class="btn admin-link" href="/admin" :aria-label="t('后台管理', 'Administration')">
          <ShieldCheck /><span>{{ t('后台管理', 'Administration') }}</span>
        </a>
        <button class="btn icon settings" :aria-label="t('显示设置', 'Display settings')" @click="preferencesOpen = true"><SlidersHorizontal /></button>
        <Notifications v-if="features.notifications !== false" />
        <button class="account" :aria-label="t('账户', 'Account') + ' ' + session.username" @click="accountOpen = true">
          <b>{{ session.username.slice(0, 1).toUpperCase() }}</b>
          <span>{{ session.username }}<small>{{ session.is_admin ? t('管理员', 'Administrator') : t('普通用户', 'User') }}</small></span>
        </button>
      </div>
    </header>
    <button
      v-if="sidebarOpen"
      class="shade"
      :aria-label="t('关闭侧栏', 'Close sidebar')"
      @click="sidebarOpen = false"
    />
    <DeviceSidebar
      class="sidebar"
      :class="{ opened: sidebarOpen, collapsed }"
      :devices="devices"
      :selected="selected"
      :linked="linked"
      :drawer="narrow"
      :instances="configs"
      :current="showEditor ? current : ''"
      :mode="mode"
      :alas="visibleAlas"
      :loading="loading"
      @select="choose"
      @instance="openConfig"
      @split="layout(isSplit ? 'single' : 'split')"
      @quality="sidebarOpen = false; qualityOpen = true"
      @alas-settings="showAlasSettings"
      @account="sidebarOpen = false; accountOpen = true"
      @close="closeSidebar"
    >
      <template #preferences>
        <template v-if="features.auto_control !== false">
          <label class="pref">
            <input v-model="watchAuto" type="checkbox" />
            {{ t('开始观看时获取空闲控制权', 'Acquire available control when watching') }}
          </label>
          <label class="pref">
            <input v-model="fullscreenAuto" type="checkbox" />
            {{ t('全屏时获取空闲控制权', 'Acquire available control on fullscreen') }}
          </label>
        </template>
        <button class="pref" :disabled="loading" @click="reload"><RefreshCw />{{ t('刷新设备', 'Refresh devices') }}</button>
        <button class="pref" @click="preferencesOpen = true"><SlidersHorizontal />{{ t('显示设置', 'Display settings') }}</button>
      </template>
    </DeviceSidebar>
    <Divider v-model="side" :label="t('调整侧栏宽度', 'Resize sidebar')" :min="205" :max="440" :initial="248" />
    <section class="content flex min-w-0 grow flex-col">
      <div v-if="failure || configError" class="error m-3" role="alert">{{ failure || configError }}</div>
      <div ref="panes" class="panes" :class="{ stacked }">
        <section v-show="mode !== 'alas'" ref="workspace" class="workspace" :class="{ split: isSplit, previews, paging, fitted: autoGrid }" @keydown.esc="finishMoving">
          <div
            v-if="visibleTiles.length"
            class="tiles"
            :class="{ flow: previews && !autoGrid, column: isSplit && previews && !paging && !autoGrid, carousel: paging }"
            :style="tileStyles"
          >
            <ViewerTile
              v-for="({ device, style, narrow: tight }, index) in cards"
              :key="device.id + ':' + (previews ? fps : 0)"
              v-model:inspecting="inspecting"
              :device="device"
              :grid="previews"
              :hide-header="prefs.hideHeaders || (autoGrid && grid.compact)"
              :style="style"
              :narrow="tight"
              :fps="fps"
              :orientation="orientation"
              :watch-auto="watchAuto && features.auto_control !== false"
              :rtc-web-codecs="rtcWebCodecs"
              :fullscreen-auto="fullscreenAuto && features.auto_control !== false"
              :actions="primary"
              :more-actions="secondary"
              :features="features"
              :alas-status="previews ? cardStatuses?.get(device.id)?.status : device.id === selected ? boundStatus : undefined"
              :alas-details="cardStatuses?.get(device.id)?.details"
              @stats="measurements = $event"
              :control-mode="controlMode"
              :sync-names="device.online && targets.has(device.id) ? targetNames : undefined"
              @toggle-auto="fullscreenAuto = !fullscreenAuto"
              @open="choose(device.id, true)"
              @alas="runtimeDevice = device.id"
              @ready="viewers.set(device.id, $event)"
              @control="control(device.id, $event)"
              @state="states.set(device.id, $event)"
              @ratio="ratios.set(device.id, $event)"
              @disposed="dispose(device.id)"
            >
              <button v-if="editing" class="position-handle" :data-place="device.id"
                :class="{ destination: hovering === device.id }" :aria-pressed="picking === device.id"
                :aria-label="t('移动窗口', 'Move preview') + ' ' + (index + 1) + ' · ' + device.name"
                @pointerdown.stop="beginMove" @pointermove.stop="trackMove" @pointerup.stop="endMove($event, device.id)"
                @pointercancel="hovering = ''" @click.stop="!$event.detail && pick(device.id)">
                <Grip /><span>{{ index + 1 }} · {{ device.name }}</span>
              </button>
            </ViewerTile>
          </div>
          <div v-else-if="!loading" class="empty-state">
            <Monitor />
            <h2>
              {{
                devices.length ? t('选择要联动的设备', 'Choose devices to link') : t('还没有可用设备', 'No devices yet')
              }}
            </h2>
            <button v-if="devices.length" class="btn mobile" @click="sidebarOpen = true">
              {{ t('选择设备', 'Select a device') }}
            </button>
            <p v-if="devices.length" class="muted">
              {{ t('从侧栏点选设备即可开始预览。', 'Select devices from the sidebar to start previews.') }}
            </p>
            <a v-else-if="session.is_admin" class="btn primary" href="/devices">
              {{ t('添加设备', 'Add device') }}
            </a>
          </div>
        </section>
        <template v-if="showEditor">
          <Divider
            v-if="isSplit"
            v-model="division"
            :stacked="stacked"
            :label="t('调整联动分区', 'Resize panes')"
            :min="splitMin"
            :max="splitMax"
            :initial="suggestedSplit"
            pane
          />
          <section v-show="!folded" class="edit-area" :class="{ rotated: narrow && phone.alasRotated }" :style="{ '--alas-scale': alasZoom / 100 }">
            <div class="edit-content">
              <h2 class="mb-3 truncate">{{ current || t('选择 ALAS 实例', 'Select an ALAS instance') }}</h2>
              <AlasPanel v-if="current" :enabled="visibleAlas" :device-id="activeId" :config="current" inline />
            </div>
          </section>
        </template>
      </div>
    </section>
    <Dialog v-if="targetDraft" :title="t('选择同步设备', 'Choose devices to sync')" @close="targetDraft = undefined">
      <form class="stack" @submit.prevent="sync(targetDraft)">
        <p class="muted">{{ t('请选择至少两台设备。组内任一设备的操作和粘贴内容都会同步。', 'Select at least two devices. Input and pasted text are shared within this group.') }}</p>
        <label v-for="device in visibleTiles.filter(d => owned.has(d.id))" :key="device.id" class="flex items-center gap-3">
          <input v-model="targetDraft" type="checkbox" :value="device.id" />
          <span class="truncate">{{ device.name }}</span>
        </label>
        <button class="btn primary" type="submit" :disabled="targetDraft.size < 2">
          {{ t('同步 ' + targetDraft.size + ' 台', 'Sync ' + targetDraft.size) }}
        </button>
      </form>
    </Dialog>
    <Dialog v-if="runtimeDevice && visibleAlas" title="ALAS" drawer @close="runtimeDevice = ''">
      <AlasPanel :enabled="visibleAlas" :device-id="runtimeDevice" />
    </Dialog>
    <Account v-if="accountOpen" @close="accountOpen = false" />
    <Dialog v-if="preferencesOpen" drawer :title="t('显示设置', 'Display settings')" @close="preferencesOpen = false">
      <section class="stack">
        <div class="flex items-center justify-between">
          {{ t('界面语言与主题', 'Language & theme') }}
          <Preferences />
        </div>
        <button
          class="btn"
          @click="
            qualityOpen = true;
            preferencesOpen = false;
          "
        >
          <Settings2 />
          {{ t('画面与画质', 'Video quality') }}
        </button>
        <label class="flex items-center gap-2">
          <input type="checkbox" v-model="rtcWebCodecs" />
          {{ t('尝试用 WebCodecs 解码 WebRTC', 'Try WebCodecs for WebRTC') }}
        </label>
        <small class="muted">{{ t('下次单设备连接时生效。浏览器不支持时自动使用原生播放。', 'Applies on the next single-device connection. Unsupported browsers use native playback.') }}</small>

        <template v-if="session.is_admin">
          <label class="field">
            {{ t('预览帧率', 'Preview rate') }}
            <select v-model.number="fps">
              <option v-for="n in [1, 2, 5, 10]" :key="n" :value="n">{{ n }} fps</option>
            </select>
          </label>
          <label v-if="previews" class="field">
            {{ t('投屏缩放', 'Preview zoom') }} · {{ automatic ? t('自动', 'Auto') : zoom + '%' }}
            <input
              type="range"
              v-bind="previewZoom"
              :value="zoom"
              @input="resizePreview"
            />
          </label>
          <a class="btn" href="/admin">{{ t('后台管理', 'Administration') }}</a>
        </template>
      </section>
    </Dialog>
    <QualityPanel
      v-if="qualityOpen"
      :device-id="!previews && states.get(selected) === 'playing' ? selected : undefined"
      :client-id="viewers.get(selected)?.clientId"
      @saved="refresh"
      @close="qualityOpen = false"
    />
  </main>
</template>
<style scoped>
.workbench {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  grid-template-columns: auto auto minmax(0, 1fr);
  font-size: var(--ui-font);
}
.sidebar { width: min(var(--side), 32vw); }
.content { grid-column: 3; grid-row: 2; min-height: 0; }
.bar {
  grid-column: 1 / -1;
  padding: 0 16px;
  min-height: 56px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
  gap: 12px;
}
.bar, .identity, .views, .grid-tools, .grouped, .utilities, .account, .status, .status span, .pref {
  display: flex;
  align-items: center;
}
.bar :deep(svg.lucide) { width: 16px; height: 16px; }
.identity { gap: 10px; }
.bar h1 { font-size: 16px; letter-spacing: -.03em; }
.app-icon, .account b {
  display: grid;
  place-items: center;
  background: var(--blue);
  color: white;
  width: 30px;
  height: 30px;
  border-radius: 9px;
}
.views, .grouped, .status {
  gap: 3px;
  padding: 3px;
  background: var(--segment);
  border-radius: 11px;
}
.views { margin-left: 8px; }
.views:empty, .status:empty, .open-side:not(.collapsed), .shade, .mobile, .settings { display: none; }
.views button, .grouped button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding-inline: 10px;
  border-radius: 8px;
  font-size: var(--ui-meta);
  font-weight: var(--ui-weight);
  color: var(--muted);
}
.views button:hover, .grouped button:where(:hover:not(:disabled)) { background: var(--hover); }
.views button[aria-pressed='true'], .device { background: var(--panel); color: var(--text); box-shadow: 0 1px 4px #0001; }
.status {
  min-width: 0;
  overflow-x: auto;
  margin-inline: auto;
  scrollbar-width: none;
  font-size: var(--ui-meta);
}
.status span { flex: none; padding: 0 6px; gap: 5px; height: 32px; border-radius: 8px; }
.status .inspect { display: inline-flex; gap: 5px; align-items: center; color: var(--blue); }
.status .inspect:hover { text-decoration: underline; }
.status b { max-width: 120px; text-overflow: ellipsis; overflow: hidden; }
.status i { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
.status i.online { background: #34c759; }
.status small { color: var(--muted); font-size: var(--ui-meta); }
.status svg.lucide { width: 13px; height: 13px; }
.current { margin-inline: auto; font-weight: 600; }
.direction { flex: none; width: auto; min-height: 34px; padding: 4px; border: 0; border-radius: 9px; background: var(--segment); font-size: var(--ui-meta); }
.grid-tools { min-width: 0; overflow-x: auto; scrollbar-width: none; gap: 8px; padding-block: 5px; }
.grouped button[aria-pressed='true'], .grouped button[data-grid='start']:not(:disabled) { background: var(--solid); color: white; }
.grouped select { min-height: 30px; width: auto; padding: 3px 4px; background: var(--segment); border: 0; }
.zoom { width: 96px; }
.sizing > span { font-size: var(--ui-meta); padding-inline: 4px; }
.sizing > span:last-of-type { min-width: 44px; text-align: center; }
@media (min-width: 901px) {
  .console .direction { order: 1; }
  .utilities { order: 3; }
}
.bar, .panes { --sync-color: #7041ce; }
.grouped [data-grid='sync'][aria-pressed='true'] { background: var(--sync-color); }
.sync-note { color: var(--primary); }
.utilities { gap: 5px; margin-left: auto; }
.status + .utilities, .current + .utilities { margin-left: 0; }
.utilities :deep(.btn.icon), .bar .open-side { border: none; background: transparent; color: var(--text); width: 30px; min-height: 32px; }
.utilities :deep(.btn:hover) { background: var(--hover); }
.utilities :deep(.language) { background: transparent; border: none; }
.admin-link { padding: 5px 10px; min-height: 34px; border-radius: 11px; font-weight: 450; }
.account { border-radius: 24px; border: 1px solid var(--border); padding: 4px 10px; gap: 7px; }
.account b { width: 22px; height: 22px; border-radius: 50%; background: var(--solid); font-size: var(--ui-meta); }
.account span { line-height: 1.2; font-size: var(--ui-meta); max-width: 92px; overflow: hidden; text-overflow: ellipsis; text-align: left; }
.account small { display: block; color: var(--muted); font-size: var(--ui-meta); }
.pref { gap: 7px; font-size: var(--ui-meta); }
.pref input { flex: none; }
@media (min-width: 901px) {
  .sidebar.collapsed, .sidebar.collapsed + .divider { display: none; }
}
@media (max-width: 1480px) {
  .linked .status small { display: none; }
}
@media (max-width: 1200px) {
  .admin-link span, .console .account span, .console h1, .status small { display: none; }
  .bar { padding-inline: 10px; gap: 7px; }
  .grouped button { padding-inline: 7px; }
  .views { margin-left: 0; }
  .zoom { width: 70px; }
  .sizing > span:first-of-type { display: none; }
}
@media (min-width: 901px) and (max-width: 1550px) {
  .console.linked { padding-inline: 10px; gap: 7px; }
  .console.linked :is(h1, .admin-link span, .account span, .sizing > span:first-of-type) { display: none; }
  .console.linked .views { margin-left: 0; }
  .console.linked .grouped button { padding-inline: 7px; }
  .console.linked .zoom { width: 70px; }
  .console.linked .utilities :deep(.language span),
  .console.linked .utilities :deep(.language .arrow) { display: none; }
}
@media (min-width: 901px) and (max-width: 1060px) {
  .console.linked :is(.views, .sizing) button span,
  .console.linked [data-grid="sync"] span { display: none; }
}
@media (max-width: 900px) {
  .mobile, .open-side:not(.collapsed), .settings { display: inline-flex; }
  .sidebar { display: none; position: fixed; inset: 0 auto 0 0; width: min(85vw, 330px); z-index: 21; }
  .sidebar.opened { display: flex; }
  .shade { display: block; position: fixed; inset: 0; background: #11111866; z-index: 20; }
  .bar { min-height: 50px; flex-wrap: wrap; gap: 3px; padding: 4px 8px; }
  .identity { gap: 5px; }
  .app-icon, .account span, .admin-link { display: none; }
  .layout-trigger { flex: none; }
  .layout-trigger [data-grid="done"] { background: var(--solid); color: white; }
  .sizing[popover]:not(:popover-open) { display: none; }
  .bar.console .sizing:popover-open {
    position: fixed;
    inset: 54px 0 auto;
    margin: 0 auto;
    width: min(344px, calc(100vw - 16px));
    max-height: calc(100dvh - 64px);
    overflow-y: auto;
    padding: 10px;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 14px;
    box-shadow: 0 6px 22px #0002;
  }
  .sizing[popover] :where(button, select) {
    width: 100%;
    min-width: 0;
    min-height: 40px;
    background: var(--segment);
    border-radius: 9px;
    font-size: var(--ui-meta);
  }
  .sizing[popover] button span { overflow: hidden; text-overflow: ellipsis; }
  .sizing[popover] :is([data-grid="arrangement"], .featured-select) { grid-column: 1 / -1; }
  .sizing[popover] .featured-select { max-width: 100%; }
  .sizing[popover] .zoom { width: 100%; min-width: 0; grid-column: 1; }
  .sizing[popover] > span:last-of-type { font-variant-numeric: tabular-nums; }
  .sizing[popover] [data-grid="move"] { grid-column: 1 / -1; }
  .sizing[popover] > select:last-child { grid-area: 1 / 2; }
  .sizing[popover] [data-grid="fit"] { grid-column: 1; }
  .sizing[popover] [data-grid="headers"] { grid-area: 2 / 2; }
  .account { border: none; padding: 5px; }
  .account b { width: 26px; height: 26px; }
  .utilities { gap: 2px; }
  .bar .utilities { margin-left: auto; }
  .status { order: 3; width: 100%; justify-content: safe center; font-size: var(--ui-meta); }
  .status span { height: 24px; padding-inline: 4px; }
  .bar.console { flex-wrap: nowrap; }
  .bar h1, .console .refresh, .console [data-grid="sync"] span, .console .utilities :deep(.preferences) { display: none; }
  .console .grouped { padding: 1px; gap: 1px; }
  .console .grouped button { min-width: 34px; padding-inline: 4px; }
  .grid-tools { gap: 3px; padding-block: 1px; }
  .grouped button { min-width: 42px; height: 36px; }
  .views button { padding-inline: 7px; }
  .current { display: none; }
  .bar .alas-tools { order: 0; margin-left: auto; }
  .bar .alas-tools + .utilities { margin-left: 0; }
}
@media (max-width: 540px) {
  .console:has([data-grid="sync"]) .layout-trigger span { display: none; }
  .views button span, .console .utilities > :not(.settings) { display: none; }
  .console .utilities { gap: 0; }
  .console .views button { padding-inline: 5px; }
  .console .identity { gap: 1px; }
  .bar .utilities :deep(.preferences) { display: none; }
}
@media (max-width: 360px) {
  .bar.console { padding-inline: 3px; gap: 1px; }
  .console .utilities { display: none; }
}
@media (max-width: 440px) {
  .bar.console .views { margin-left: 0; }
}
@media (max-width: 415px) {
  .bar.console.linked { padding-inline: 3px; gap: 1px; }
  .console.linked .grouped button { min-width: 29px; padding-inline: 2px; }
  .console.linked .open-side { width: 26px; }
  .console.linked .grid-tools { gap: 1px; }
}
.panes {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.workspace,
.edit-area {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 10px 18px 16px;
}
.workspace.previews { padding: 12px; }
.workspace.fitted { overflow: hidden; }
.workspace.fitted .tiles { place-items: center; place-content: center; }
.workspace.fitted .tiles > .tile { min-width: 0; min-height: 0; }
.grouped .featured-select { max-width: 128px; }
.position-handle {
  position: absolute;
  inset: 0;
  z-index: 12;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 4px;
  background: #0b173a80;
  color: white;
  border-radius: inherit;
  cursor: grab;
  touch-action: none;
  user-select: none;
  overflow: hidden;
}
.position-handle span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.position-handle:active { cursor: grabbing; }
.position-handle:is(.destination, [aria-pressed=true], :focus-visible) {
  background: #1357bd80;
  box-shadow: inset 0 0 0 3px var(--blue);
}
.workspace.split {
  flex: 0 0 var(--split);
}
.panes.stacked {
  flex-direction: column;
  overflow: auto;
}
.tiles.flow {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  align-content: flex-start;
}
.tiles.flow > .tile { flex: none; max-width: 100%; }
.tiles.column, .tiles.carousel {
  flex-wrap: nowrap;
  overscroll-behavior: contain;
}
.tiles.column { flex-direction: column; overflow-y: auto; scrollbar-width: thin; }
.tiles.carousel {
  overflow: auto hidden;
  scroll-snap-type: x mandatory;
  scrollbar-width: none;
}
.tiles.carousel > .tile {
  width: 100%;
  height: 100%;
  scroll-snap-align: start;
  scroll-snap-stop: always;
}
.previews .tiles { place-content: start; }
.tiles {
  display: grid;
  grid-template: minmax(0, 1fr) / minmax(0, 1fr);
  gap: 12px;
  height: 100%;
}
.empty-state {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  text-align: center;
}
.empty-state svg.lucide {
  width: 46px;
  height: 46px;
  color: var(--primary);
  stroke-width: 1.3;
}
.edit-area {
  padding: 12px;
  margin: 14px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
}
.edit-content { display: contents; }
/* Swap the viewport before rotating. Keep the same editor and its draft mounted. */
.edit-area.rotated {
  position: relative;
  container-type: size;
  padding: 0;
  overflow: clip;
}
.rotated .edit-content {
  position: absolute;
  top: 0;
  left: 0;
  width: 100cqh;
  height: 100cqw;
  transform-origin: top left;
  transform: translateX(100cqw) rotate(90deg);
  display: block;
  padding: 12px;
  overflow: auto;
  overscroll-behavior: contain;
}
@media (max-width: 900px) {
  .workspace, .workspace.previews { padding: 8px; }
  .tiles { gap: 8px; }
  .edit-area { margin: 6px; }
  .workspace.previews.paging { padding: 4px; overflow: hidden; }
  .stacked .edit-area { margin: 2px 4px 4px; }
}
</style>

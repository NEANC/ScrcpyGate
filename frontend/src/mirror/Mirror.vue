<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowReactive, watch } from 'vue';
import {
  Columns2,
  LayoutGrid,
  Link2,
  Menu,
  Monitor,
  MousePointer2,
  Play,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Square,
  UserRound,
} from '@lucide/vue';
import { ApiError, request } from '../api';
import { errorText, preference, session, t, toast } from '../app';
import Account from '../components/Account.vue';
import Dialog from '../components/Dialog.vue';
import Notifications from '../components/Notifications.vue';
import Preferences from '../components/Preferences.vue';
import QualityPanel from './QualityPanel.vue';
import AlasPanel from './AlasPanel.vue';
import DeviceSidebar from './DeviceSidebar.vue';
import Divider from './Divider.vue';
import ViewerTile from './ViewerTile.vue';
import {
  gridColumns,
  normalizeDevice,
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
  user?: { username: string; is_admin: boolean; alas_visible: boolean; is_active: boolean };
}
const initialDevice = new URLSearchParams(location.search).get('device');
const mode = ref<Layout>(
  !initialDevice && session.is_admin && preference('scrcpygate-view-mode') === 'grid' ? 'grid' : 'single',
);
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
const side = ref(Math.min(440, Math.max(205, Number(preference(sideKey)) || 260))),
  split = ref({ width: 55, height: 50 });
const stacked = ref(false),
  panes = ref<HTMLElement>();
const axis = computed(() => (stacked.value ? 'height' : 'width'));
const zoom = ref(Number(preference('scrcpygate-grid-zoom')) || 0);
const fps = ref(Number(preference('scrcpygate-grid-fps')) || 1);
const orientation = ref(preference('scrcpygate-grid-orientation') || 'device');
const watchAuto = ref(preference('scrcpygate-watch-auto-control') === '1');
const fullscreenAuto = ref(preference('scrcpygate-fullscreen-auto-control') !== '0');
const viewers = shallowReactive(new Map<string, Viewer>());
const owned = ref(new Set<string>()),
  states = ref(new Map<string, ViewerState>()),
  ratios = ref(new Map<string, number>());
const busy = ref(false),
  controlMode = ref(false),
  syncing = ref(false);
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
  if (isGrid.value) return devices.value;
  if (isSplit.value && session.is_admin)
    return linked.value.map((id) => devices.value.find((d) => d.id === id)).filter((d): d is MirrorDevice => !!d);
  return sessionDevice.value ? [sessionDevice.value] : [];
});
const columns = computed(() =>
  !previews.value
    ? 1
    : gridColumns(
        bounds.value.width,
        bounds.value.height,
        visibleTiles.value.map((d) => ratios.value.get(d.id) || (orientation.value === 'portrait' ? 9 / 16 : 16 / 9)),
        zoom.value,
      ),
);
const showEditor = computed(() => visibleAlas.value && (isSplit.value || mode.value === 'alas'));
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
let timer = 0,
  revision = 0,
  catalogGeneration = 0;
let observe: ResizeObserver | undefined;
const pendingCounts = new Map<string, number>();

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
  try {
    const data = await request<Snapshot>('/api/workbench/snapshot');
    if (stamp !== revision) return;
    if (data.user && (data.user.username !== session.username || data.user.is_admin !== session.is_admin)) {
      document.dispatchEvent(new Event('scrcpygate:auth-invalid'));
      return;
    }
    if (data.user) session.alas_visible = data.user.alas_visible;
    snapshot.value = data;
    devices.value = data.devices.map(normalizeDevice).filter((d) => d.id && d.permission);
    for (const d of devices.value) d.viewers = pendingCounts.get(d.id) ?? d.viewers;
    const ids = devices.value.map((d) => d.id);
    linked.value = selectVisibleDevices(linked.value, ids);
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
    if (!selectedConfig.value)
      current.value =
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

// Clear an active touch on its original destinations before changing the group.
function sync(value: boolean) {
  if (syncing.value === value) return;
  for (const v of viewers.values()) v.cancelInput?.();
  syncing.value = value && owned.value.size >= 2;
}

// Leaving multi-control releases just the preview leases.
function exitControl() {
  sync(false);
  controlMode.value = false;
  for (const v of viewers.values()) v.release();
}

// Derive eligibility only from positive control acknowledgements.
function control(id: string, value: boolean) {
  if (value) owned.value.add(id);
  else {
    owned.value.delete(id);
    if (owned.value.size < 2) sync(false);
  }
}

// Forget the exact tile when the group shrinks. The remaining viewers keep their sockets.
function dispose(id: string) {
  control(id, false);
  viewers.delete(id);
  states.value.delete(id);
  ratios.value.delete(id);
}

// Keep a playing single viewer when opening its editor. Additions switch to the low-rate grid.
function layout(next: Layout) {
  if ((next === 'grid' && !session.is_admin) || (next === 'split' && !visibleAlas.value)) return;
  if (previews.value && mode.value !== next) exitControl();
  if (next === 'split' && !isSplit.value) {
    keepLive.value = !isGrid.value && liveIds.value.includes(selected.value);
    linked.value = [...liveIds.value];
  }
  if (next === 'single' && isSplit.value && linked.value.length) selected.value = linked.value[0];
  mode.value = next;
  if (next === 'grid' || next === 'single') preference('scrcpygate-view-mode', next);
  runtimeDevice.value = '';
  sidebarOpen.value = false;
}

// Opening an instance must not switch or restart the watched device.
function openConfig(item: Instance) {
  if (!visibleAlas.value) return;
  current.value = item.config_name;
  sidebarOpen.value = false;
  if (!showEditor.value) layout(liveIds.value.length ? 'split' : 'alas');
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

// A direct device selection in the linked workspace toggles only that preview.
async function choose(id: string, open = false) {
  const d = devices.value.find((item) => item.id === id);
  if (!d) return;
  sidebarOpen.value = false;
  if (isSplit.value && session.is_admin && !open) {
    if (linked.value.includes(id)) {
      linked.value = linked.value.filter((x) => x !== id);
      return;
    }
    if (!d.online || linked.value.length >= 12) {
      toast(d.online ? t('预览数量已达上限', 'Preview limit reached') : deviceStatus(d));
      return;
    }
    const restart = keepLive.value;
    keepLive.value = false;
    linked.value = [...linked.value, id];
    await start(restart ? linked.value : [id]);
    return;
  }
  if (open || isGrid.value || mode.value === 'alas') layout('single');
  selected.value = id;
  const url = new URL(location.href);
  url.searchParams.set('device', id);
  history.replaceState(null, '', url);
  if (d.online && primary.value.concat(secondary.value).includes('watch')) await start([id]);
}

// Stop only this browser's own watchers.
async function stopAll() {
  if (!confirm(t('停止当前所有投屏？', 'Stop all your streams?'))) return;
  exitControl();
  busy.value = true;
  try {
    await Promise.all([...viewers.values()].map((v) => v.stop()));
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}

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
  const d = devices.value.find((item) => item.id === detail?.device_id);
  if (!d) return;
  if (detail.type === 'viewer_count') d.viewers = detail.viewer_count;
  if (detail.type === 'device_status') {
    d.online = detail.adb_ok;
    d.state = detail.adb_state;
  }
  if (detail.type === 'control_lock') d.controller = detail.lock?.username || '';
}

watch([visibleAlas, scope], () => {
  if (!visibleAlas.value && (isSplit.value || mode.value === 'alas')) layout('single');
  void instances(true);
});
watch(side, (v) => preference(sideKey, String(v)));
watch(orientation, (v) => preference('scrcpygate-grid-orientation', v));
watch(zoom, (v) => preference('scrcpygate-grid-zoom', String(v)));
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
  setTargets(() => (syncing.value ? [...viewers.values()].filter((v) => v.owned) : []));
  document.addEventListener('scrcpygate:event', event as EventListener);
  if (window.ResizeObserver) {
    observe = new ResizeObserver((entries) => {
      for (const { target, contentRect } of entries) {
        if (target === panes.value) stacked.value = contentRect.width < 720;
        else bounds.value = { width: contentRect.width, height: contentRect.height };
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
  observe?.disconnect();
  sync(false);
  setTargets(() => []);
});
</script>
<template>
  <main
    class="workbench flex h-dvh overflow-hidden bg-surface"
    :style="{ '--side': side + 'px', '--split': split[axis] + '%' }"
    @keydown.esc="sidebarOpen = false"
  >
    <button
      v-if="sidebarOpen"
      class="shade"
      :aria-label="t('关闭侧栏', 'Close sidebar')"
      @click="sidebarOpen = false"
    />
    <DeviceSidebar
      class="sidebar"
      :class="{ opened: sidebarOpen }"
      :devices="devices"
      :selected="selected"
      :linked="linked"
      :instances="configs"
      :current="showEditor ? current : ''"
      :mode="mode"
      :alas="visibleAlas"
      :loading="loading"
      @select="choose"
      @instance="openConfig"
      @split="layout(isSplit ? 'single' : 'split')"
      @close="sidebarOpen = false"
    />
    <Divider v-model="side" :label="t('调整侧栏宽度', 'Resize sidebar')" :min="205" :max="440" :initial="260" />
    <section class="flex min-w-0 grow flex-col">
      <header class="bar">
        <button class="btn icon mobile" :aria-label="t('展开设备列表', 'Open devices')" @click="sidebarOpen = true">
          <Menu />
        </button>
        <div class="min-w-0 grow">
          <h1 class="truncate">
            {{
              mode === 'alas'
                ? current || 'ALAS'
                : isGrid
                  ? t('总控台', 'Console')
                  : isSplit
                    ? t('联动模式', 'Linked view')
                    : sessionDevice?.name || t('投屏工作台', 'Mirror workbench')
            }}
          </h1>
          <div v-if="features.status !== false" class="status">
            <span v-if="previews">{{ visibleTiles.length }} {{ t('台设备', 'devices') }}</span>
            <template v-else-if="sessionDevice && mode !== 'alas'">
              <span v-if="features.status_device !== false">{{ deviceStatus(sessionDevice) }}</span>
              <span v-if="features.status_viewers !== false">
                {{ sessionDevice.viewers }} {{ t('人观看', 'watching') }}
              </span>
              <span v-if="features.status_quality !== false">
                {{ t(snapshot?.quality?.selected_preset_name || '') }}
              </span>
            </template>
          </div>
        </div>
        <nav class="views" :aria-label="t('视图布局', 'View layout')">
          <button
            v-if="mode !== 'single'"
            data-layout="single"
            :aria-label="t('单屏', 'Single')"
            @click="layout('single')"
          >
            <Monitor />
            <span>{{ t('单屏', 'Single') }}</span>
          </button>
          <button
            v-if="visibleAlas"
            :aria-label="t('联动模式', 'Linked view')"
            :aria-pressed="isSplit"
            @click="layout(isSplit ? 'single' : 'split')"
          >
            <Columns2 />
            <span>{{ t('联动', 'Link') }}</span>
          </button>
          <button
            v-if="session.is_admin"
            data-layout="grid"
            :aria-label="t('总控台', 'Console')"
            :aria-pressed="isGrid"
            @click="layout(isGrid ? 'single' : 'grid')"
          >
            <LayoutGrid />
            <span>{{ t('总控台', 'Console') }}</span>
          </button>
        </nav>
        <button
          class="btn icon"
          :aria-label="t('刷新设备', 'Refresh devices')"
          :disabled="loading"
          @click="
            refresh();
            instances(false, true);
          "
        >
          <RefreshCw :class="{ spin: loading }" />
        </button>
        <button class="btn icon" :aria-label="t('显示设置', 'Display settings')" @click="preferencesOpen = true">
          <SlidersHorizontal />
        </button>
        <Notifications v-if="features.notifications !== false" />
        <button
          class="btn icon"
          :aria-label="t('账户', 'Account') + ' ' + session.username"
          @click="accountOpen = true"
        >
          <UserRound />
        </button>
      </header>
      <div v-if="previews" class="grid-tools">
        <template v-if="primary.includes('watch') || secondary.includes('watch')">
          <button
            data-grid="start"
            :disabled="busy || !visibleTiles.length"
            :aria-label="t('全部预览', 'Start all previews')"
            @click="start(visibleTiles.map((d) => d.id))"
          >
            <Play />
            <span>{{ t('全部预览', 'Start all') }}</span>
          </button>
          <button :disabled="busy || !states.size" :aria-label="t('全部停止', 'Stop all')" @click="stopAll">
            <Square />
            <span>{{ t('全部停止', 'Stop all') }}</span>
          </button>
        </template>
        <button
          v-if="primary.includes('acquire') || secondary.includes('acquire')"
          data-grid="control"
          :aria-label="t('控制模式', 'Control mode')"
          :aria-pressed="controlMode"
          @click="controlMode ? exitControl() : (controlMode = true)"
        >
          <MousePointer2 />
          <span>{{ controlMode ? t('退出控制', 'Release all') : t('控制模式', 'Control mode') }}</span>
        </button>
        <button
          v-if="controlMode"
          data-grid="sync"
          :disabled="owned.size < 2"
          :aria-label="t('同步控制', 'Sync control')"
          :aria-pressed="syncing"
          @click="sync(!syncing)"
        >
          <Link2 />
          <span>{{ t('同步控制', 'Sync control') }} · {{ owned.size }}</span>
        </button>
        <small v-if="syncing" class="text-accent">
          {{ t('操作和粘贴内容将同步', 'Input and pasted text are shared') }}
        </small>
        <button class="ml-auto" @click="zoom = 0">{{ t('自动等分', 'Auto fit') }}</button>
        <input
          class="zoom"
          type="range"
          min="170"
          max="680"
          step="10"
          :value="zoom || bounds.width / columns"
          :aria-label="t('预览宽度', 'Preview width')"
          @input="zoom = Number(($event.target as HTMLInputElement).value)"
        />
      </div>
      <div v-if="failure || configError" class="error m-3" role="alert">{{ failure || configError }}</div>
      <div ref="panes" class="panes" :class="{ stacked }">
        <section v-show="mode !== 'alas'" ref="workspace" class="workspace" :class="{ split: isSplit }">
          <div
            v-if="visibleTiles.length"
            class="tiles"
            :style="{
              gridTemplateColumns: 'repeat(' + columns + ',minmax(0,1fr))',
              gridAutoRows: previews ? (zoom ? 'auto' : 'minmax(232px,1fr)') : 'minmax(230px,1fr)',
            }"
          >
            <ViewerTile
              v-for="device in visibleTiles"
              :key="device.id + ':' + (previews ? fps : 0)"
              :device="device"
              :grid="previews"
              :fps="fps"
              :portrait="previews && orientation === 'portrait'"
              :style="
                previews && zoom
                  ? { height: Math.max(232, zoom / (ratios.get(device.id) || 1.6) + 92) + 'px' }
                  : undefined
              "
              :watch-auto="watchAuto && features.auto_control !== false"
              :fullscreen-auto="fullscreenAuto && features.auto_control !== false"
              :actions="primary"
              :more-actions="secondary"
              :features="features"
              :control-mode="controlMode"
              @toggle-auto="fullscreenAuto = !fullscreenAuto"
              @open="choose(device.id, true)"
              @alas="runtimeDevice = device.id"
              @ready="viewers.set(device.id, $event)"
              @control="control(device.id, $event)"
              @state="states.set(device.id, $event)"
              @ratio="ratios.set(device.id, $event)"
              @disposed="dispose(device.id)"
            />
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
            v-model="split[axis]"
            :stacked="stacked"
            :label="t('调整联动分区', 'Resize panes')"
            :min="28"
            :max="75"
            :initial="stacked ? 50 : 55"
            percent
          />
          <section class="edit-area">
            <h2 class="mb-3 truncate">{{ current || t('选择 ALAS 实例', 'Select an ALAS instance') }}</h2>
            <AlasPanel v-if="current" :enabled="visibleAlas" :device-id="activeId" :config="current" inline />
          </section>
        </template>
      </div>
    </section>
    <Dialog v-if="runtimeDevice && visibleAlas" title="ALAS" wide @close="runtimeDevice = ''">
      <AlasPanel :enabled="visibleAlas" :device-id="runtimeDevice" />
    </Dialog>
    <Account v-if="accountOpen" @close="accountOpen = false" />
    <Dialog v-if="preferencesOpen" :title="t('显示设置', 'Display settings')" @close="preferencesOpen = false">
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
        <template v-if="features.auto_control !== false">
          <label class="toolbar">
            <input v-model="watchAuto" type="checkbox" />
            {{ t('开始观看时获取空闲控制权', 'Acquire available control when watching') }}
          </label>
          <label class="toolbar">
            <input v-model="fullscreenAuto" type="checkbox" />
            {{ t('全屏时获取空闲控制权', 'Acquire available control on fullscreen') }}
          </label>
        </template>
        <template v-if="session.is_admin">
          <label class="field">
            {{ t('预览帧率', 'Preview rate') }}
            <select v-model.number="fps">
              <option v-for="n in [1, 2, 5, 10]" :key="n" :value="n">{{ n }} fps</option>
            </select>
          </label>
          <label class="field">
            {{ t('画面方向', 'Orientation') }}
            <select v-model="orientation">
              <option value="portrait">{{ t('统一竖屏', 'Portrait') }}</option>
              <option value="device">{{ t('跟随设备', 'Device') }}</option>
            </select>
          </label>
          <label v-if="previews" class="field">
            {{ t('预览宽度', 'Preview width') }}
            <input
              type="range"
              min="170"
              max="680"
              step="10"
              :value="zoom || bounds.width / columns"
              @input="zoom = Number(($event.target as HTMLInputElement).value)"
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
.sidebar {
  width: min(var(--side), 32vw);
}
.bar,
.grid-tools,
.views,
.grid-tools button,
.views button {
  display: flex;
  align-items: center;
  gap: 7px;
}
.bar,
.grid-tools {
  padding: 12px 20px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.bar h1 {
  font-size: 18px;
}
.status {
  white-space: nowrap;
  overflow: auto;
  color: var(--muted);
  font-size: 12px;
  scrollbar-width: none;
}
.status span + span::before {
  content: '·';
  padding-inline: 8px;
}
.views {
  background: var(--bg);
  border-radius: 10px;
  padding: 3px;
  gap: 3px;
  margin-right: 5px;
}
.views:empty {
  display: none;
}
.views button,
.grid-tools button {
  padding: 7px 10px;
  border-radius: 8px;
  font-weight: 550;
  font-size: 13px;
}
.views button:hover,
.grid-tools button:hover {
  background: var(--hover);
}
.views button[aria-pressed='true'],
.grid-tools button[aria-pressed='true'] {
  background: var(--soft);
  color: var(--primary);
}
.grid-tools {
  padding-block: 6px;
  overflow: auto;
  white-space: nowrap;
}
.grid-tools button {
  flex: none;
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
  padding: 16px;
}
.workspace.split {
  flex: 0 0 var(--split);
}
.panes.stacked {
  flex-direction: column;
  overflow: auto;
}
.stacked .workspace.split,
.stacked .edit-area {
  min-height: 200px;
}
.tiles {
  display: grid;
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
  background: var(--panel);
}
.mobile,
.shade {
  display: none;
}
@media (max-width: 900px) {
  .mobile {
    display: inline-flex;
  }
  .sidebar {
    display: none;
    width: min(85vw, 330px);
    position: fixed;
    inset: 0 auto 0 0;
    z-index: 21;
  }
  .sidebar.opened {
    display: flex;
  }
  .shade {
    display: block;
    position: fixed;
    inset: 0;
    background: #07163070;
    z-index: 20;
  }
  .bar {
    padding: 7px 9px;
    gap: 3px;
  }
  .bar h1 {
    font-size: 15px;
  }
  .workspace,
  .edit-area {
    padding: 8px;
  }
  .tiles {
    gap: 8px;
  }
  .views button,
  .grid-tools button {
    height: 44px;
    justify-content: center;
    min-width: 44px;
  }
  .views button span,
  .grid-tools button span,
  .zoom {
    display: none;
  }
  .grid-tools {
    padding: 2px 8px;
    flex-wrap: wrap;
    gap: 4px;
  }
  .grid-tools small {
    order: 1;
    width: 100%;
    text-align: center;
    white-space: normal;
    padding-bottom: 4px;
  }
}
@media (max-width: 540px) {
  .views {
    margin: 0;
    gap: 0;
    padding: 0;
    background: none;
  }
  .bar .btn.icon,
  .views button {
    border: 0;
    width: 34px;
    min-width: 34px;
    padding: 0;
  }
  .views [data-layout='single']:has(+ [aria-pressed='true']) {
    display: none;
  }
}
</style>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
  ArrowLeft,
  Bot,
  Camera,
  ChevronUp,
  Ellipsis,
  House,
  Keyboard,
  LayoutList,
  LoaderCircle,
  Maximize,
  Minimize,
  Monitor,
  MousePointer2,
  Play,
  RotateCw,
  Square,
  X,
} from '@lucide/vue';
import { createViewer, type Viewer, type ViewerState } from '../media';
import { request } from '../api';
import { errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import { canControlDevice, deviceStatus, type MirrorDevice } from './model';

const props = defineProps<{
  device: MirrorDevice;
  grid: boolean;
  fps: number;
  portrait: boolean;
  controlMode: boolean;
  watchAuto: boolean;
  fullscreenAuto: boolean;
  actions: string[];
  moreActions: string[];
  features: Record<string, boolean>;
}>();
const emit = defineEmits<{
  state: [state: ViewerState];
  control: [owned: boolean];
  ready: [viewer: Viewer];
  disposed: [];
  alas: [];
  open: [];
  toggleAuto: [];
  ratio: [value: number];
}>();
const screens: Record<string, HTMLVideoElement | null> = {};
const rtcMounted = ref(false);
const tile = ref<HTMLElement>(),
  viewer = shallowRef<Viewer>();
const state = ref<ViewerState>('idle'),
  owned = ref(false),
  owner = ref(''),
  detail = ref('');
const fullscreen = ref(false),
  rotation = ref(0),
  menu = ref(''),
  textOpen = ref(false),
  textValue = ref('');
const stats = ref<Record<string, unknown>>({});
const activeScreen = computed(() => rtcMounted.value && stats.value.protocol === 'webrtc' ? 'rtc' : 'ws');
const playing = computed(() => state.value === 'playing');
const live = computed(() => playing.value || state.value === 'starting' || state.value === 'retrying');
const allowed = computed(() => canControlDevice(props.device) && (!props.grid || props.controlMode));
const status = computed(
  () =>
    ({
      starting: t('正在连接', 'Connecting'),
      playing: t('正在观看', 'Live'),
      retrying: t('正在恢复', 'Reconnecting'),
      error: detail.value || t('连接失败', 'Connection failed'),
      idle: props.device.online ? t('准备就绪', 'Ready') : deviceStatus(props.device),
    })[state.value],
);
const labels = computed<Record<string, string>>(() => ({
  watch: live.value
    ? t('停止观看', 'Stop watching')
    : props.grid
      ? t('开始截图', 'Preview')
      : t('开始观看', 'Start watching'),
  acquire: owned.value ? t('释放控制', 'Release') : t('获取控制', 'Take control'),
  '@alas': 'ALAS',
  nav: t('导航', 'Navigation'),
  keyboard: t('键盘', 'Keyboard'),
  fullscreen: fullscreen.value ? t('退出全屏', 'Exit fullscreen') : t('全屏', 'Fullscreen'),
  rotate: t('旋转', 'Rotate'),
  more: t('更多', 'More'),
  shot: t('截图', 'Screenshot'),
  alt_keyboard: t('备用键盘', 'Alternate keyboard'),
  auto_control: props.fullscreenAuto
    ? t('关闭全屏自动控制', 'Disable control on fullscreen')
    : t('开启全屏自动控制', 'Enable control on fullscreen'),
  text_input: t('文本输入', 'Send text'),
  reset_view: t('恢复自动方向', 'Reset orientation'),
  volume_up: t('音量增加', 'Volume up'),
  volume_down: t('音量降低', 'Volume down'),
  notification_panel: t('安卓通知栏', 'Notifications'),
  settings_panel: t('快捷设置', 'Quick settings'),
  collapse_panels: t('收起系统面板', 'Close panels'),
}));
const icons = computed<Record<string, unknown>>(() => ({
  watch: live.value ? Square : Play,
  acquire: MousePointer2,
  '@alas': Bot,
  nav: ChevronUp,
  keyboard: Keyboard,
  fullscreen: fullscreen.value ? Minimize : Maximize,
  rotate: RotateCw,
  more: Ellipsis,
  shot: Camera,
}));
const visible = computed(() =>
  props.actions.filter(
    (id) =>
      (id !== 'more' || props.moreActions.length) &&
      (id !== 'acquire' || allowed.value || owned.value) &&
      (!props.grid || fullscreen.value || ['watch', 'acquire', 'fullscreen', 'rotate', 'more'].includes(id)),
  ),
);
const diagnostics = computed(() => {
  const s = stats.value;
  return [
    s.protocol,
    s.width && s.height ? s.width + '×' + s.height : '',
    s.kbps != null ? s.kbps + ' kbps' : '',
    s.fps != null ? s.fps + ' fps' : '',
    s.rttMs != null ? 'RTT ' + s.rttMs + ' ms' : '',
  ]
    .filter(Boolean)
    .join(' · ');
});

// A lease granted on another device must never enable this tile.
function disabled(id: string) {
  if (id === 'watch') return !live.value && !props.device.online;
  if (id === 'acquire') return !owned.value && (!allowed.value || !playing.value);
  if (['more', 'fullscreen', 'rotate', 'reset_view', '@alas', 'auto_control'].includes(id)) return false;
  return id === 'shot' ? !playing.value : !owned.value;
}

// Apply transport changes without carrying RTT or throughput over from the retired transport.
function updateStats(value: Record<string, unknown>) {
  if (value.protocol && value.protocol !== stats.value.protocol) stats.value = {};
  if (Object.keys(value).some((k) => stats.value[k] !== value[k])) Object.assign(stats.value, value);
}

// A reconnect does not grant control automatically if permissions changed during negotiation.
function updateState(next: ViewerState, message = '') {
  state.value = next;
  detail.value = message;
  if (!live.value) stats.value = {};
  emit('state', next);
  if (playing.value && !props.grid && props.watchAuto && allowed.value) void viewer.value?.acquire(false, true);
}

// Confirm takeover of another connection even when it is signed in to this same account.
async function acquire() {
  if (!viewer.value || !allowed.value || !playing.value) return;
  const force = !!(owner.value || props.device.controller);
  if (force && (props.grid || !confirm(t('接管当前控制权？', 'Take over the current controller?')))) return;
  if (!(await viewer.value.acquire(force, !force))) toast(t('控制权暂不可用', 'Control is unavailable'), 'info');
}

// Keep the painted rectangle, input transform and layout aspect ratio in step.
function rotate(degrees: number) {
  rotation.value = degrees % 360;
  viewer.value?.setRotation(rotation.value);
  const v = screens[activeScreen.value];
  if (v?.videoHeight && v.videoWidth)
    emit('ratio', Math.abs(rotation.value) % 180 ? v.videoHeight / v.videoWidth : v.videoWidth / v.videoHeight);
}

// Automatic portrait orientation only turns landscape frames.
function orient() {
  const v = screens[activeScreen.value];
  rotate(props.portrait && v && v.videoWidth > v.videoHeight ? 90 : 0);
}

// A fullscreen profile is temporary. The gateway decides whether other viewers prevent a change.
async function syncFullscreen() {
  const active = document.fullscreenElement === tile.value;
  if (active === fullscreen.value) return;
  fullscreen.value = active;
  if (!playing.value || props.grid) return;
  if (active && props.fullscreenAuto && allowed.value) void viewer.value?.acquire(false, true);
  try {
    const result = await request<{ deferred: boolean }>(
      '/api/devices/' + encodeURIComponent(props.device.id) + '/mirror/settings',
      {
        method: 'PUT',
        body: { fullscreen: active, client_id: viewer.value?.clientId },
      },
    );
    if (result.deferred) toast(t('其他用户正在观看，画质切换已推迟', 'Quality change deferred while others watch'));
  } catch (e) {
    toast(errorText(e), 'error');
  }
}

// Fall back to downloading the frame when clipboard writes are unavailable on HTTP.
async function screenshot() {
  const v = screens[activeScreen.value];
  if (!v?.videoWidth) return;
  const canvas = document.createElement('canvas');
  canvas.width = v.videoWidth;
  canvas.height = v.videoHeight;
  canvas.getContext('2d')?.drawImage(v, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error(t('截图失败', 'Screenshot failed'));
  if (navigator.clipboard?.write && window.ClipboardItem) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast(t('截图已复制', 'Screenshot copied'), 'success');
      return;
    } catch {
      /* A denied clipboard write leaves local download available. */
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = props.device.name + '.png';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Both menu levels route the same action through a single device and lease check.
async function run(id: string) {
  const v = viewer.value;
  if (!v || disabled(id)) return;
  if (id === 'nav' || id === 'more') {
    menu.value = menu.value === id ? '' : id;
    return;
  }
  menu.value = '';
  try {
    switch (id) {
      case 'watch':
        return live.value ? await v.stop() : await v.start();
      case 'acquire':
        return owned.value ? v.release() : await acquire();
      case '@alas':
        return emit('alas');
      case 'fullscreen':
        return fullscreen.value ? await document.exitFullscreen() : await tile.value!.requestFullscreen();
      case 'keyboard':
        return v.keyboard?.();
      case 'text_input':
      case 'alt_keyboard':
        textOpen.value = true;
        return;
      case 'volume_up':
        return v.key(24);
      case 'volume_down':
        return v.key(25);
      case 'notification_panel':
        v.send(Uint8Array.of(5).buffer);
        return;
      case 'settings_panel':
        v.send(Uint8Array.of(6).buffer);
        return;
      case 'collapse_panels':
        v.send(Uint8Array.of(7).buffer);
        return;
      case 'reset_view':
        return orient();
      case 'rotate':
        return rotate(rotation.value + 90);
      case 'auto_control':
        return emit('toggleAuto');
      case 'shot':
        return await screenshot();
    }
  } catch (e) {
    toast(errorText(e), 'error');
  }
}

// Never retain text after dismissing, sending or losing a control lease.
function closeText(send = false) {
  if (send && owned.value) viewer.value?.text(textValue.value);
  textValue.value = '';
  textOpen.value = false;
}

// Keep the decoder mounted after its first frame. A static Android screen may never send another.
async function mountRtc(mount: boolean) {
  rtcMounted.value = mount;
  if (!mount) return;
  await nextTick();
  return screens.rtc ?? undefined;
}

watch([() => props.portrait, activeScreen], orient);
watch(allowed, (ok) => {
  if (!ok) viewer.value?.release();
});
onMounted(() => {
  viewer.value = createViewer(screens.ws!, {
    mountRtc,
    deviceId: props.device.id,
    grid: props.grid,
    fps: props.grid ? props.fps : undefined,
    onState: updateState,
    onStats: updateStats,
    onNotice: (message) => toast(message, 'error'),
    onControl: (ok, name) => {
      owned.value = ok;
      owner.value = name || '';
      if (!ok) {
        menu.value = '';
        closeText();
      }
      emit('control', ok);
    },
  });
  emit('ready', viewer.value);
});
onBeforeUnmount(() => {
  viewer.value?.destroy();
  emit('disposed');
});
</script>
<template>
  <article
    ref="tile"
    class="tile"
    :class="{ compact: grid }"
    @fullscreenchange="syncFullscreen"
    @keydown.esc="menu = ''"
  >
    <header v-if="grid">
      <strong class="truncate">{{ device.name }}</strong>
      <button class="ml-auto" @click="$emit('open')">{{ t('打开', 'Open') }}</button>
    </header>
    <div class="screen" @pointerdown="menu = ''">
      <video
        v-for="kind in rtcMounted ? ['rtc', 'ws'] : ['ws']"
        :key="kind"
        :ref="node => { screens[kind] = node as HTMLVideoElement | null }"
        autoplay
        muted
        playsinline
        :tabindex="kind === activeScreen ? 0 : -1"
        :aria-hidden="kind !== activeScreen"
        :aria-label="kind === activeScreen ? t('设备画面', 'Device screen') + ' ' + device.name : undefined"
        :class="{ turned: rotation % 180 !== 0, 'pointer-events-none opacity-0': kind !== activeScreen }"
        :style="{ transform: 'rotate(' + rotation + 'deg)' }"
        @resize="kind === activeScreen && orient()"
      />
      <div v-if="!playing" class="overlay">
        <LoaderCircle v-if="live" class="spin" />
        <Monitor v-else />
        <strong :class="{ 'text-sm': grid }">{{ status }}</strong>
        <button v-if="!live && actions.includes('watch') && device.online" class="btn primary" @click="run('watch')">
          <Play />
          {{ state === 'error' ? t('重试', 'Retry') : labels.watch }}
        </button>
      </div>
      <span v-if="owned" class="control-dot">{{ t('控制中', 'In control') }}</span>
    </div>
    <footer @focusout="!($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node) && (menu = '')">
      <div v-if="!grid && features.status !== false" class="readout">
        <strong v-if="features.status_control !== false">
          {{ owned ? t('控制中', 'In control') : owner || device.controller || t('仅观看', 'View only') }}
        </strong>
        <span v-if="features.status_quality !== false">{{ diagnostics }}</span>
      </div>
      <div class="dock">
        <button
          v-for="id in visible"
          :key="id"
          type="button"
          :data-action="id"
          :disabled="disabled(id)"
          :class="{ active: menu === id || (id === 'acquire' && owned) }"
          :title="labels[id]"
          :aria-label="labels[id]"
          @click="run(id)"
        >
          <component :is="icons[id]" v-if="icons[id]" />
          <span :class="{ 'sr-only': grid && !!icons[id] }">{{ labels[id] }}</span>
        </button>
      </div>
      <div v-if="menu" class="popup" role="group">
        <template v-if="menu === 'nav'">
          <button
            v-for="[code, icon, label] of [
              [4, ArrowLeft, t('返回', 'Back')],
              [3, House, t('主页', 'Home')],
              [187, LayoutList, t('最近任务', 'Recents')],
            ] as const"
            :key="code"
            @click="
              viewer?.key(code);
              menu = '';
            "
          >
            <component :is="icon" />
            {{ label }}
          </button>
        </template>
        <template v-else>
          <button v-for="id in moreActions" :key="id" :data-action="id" :disabled="disabled(id)" @click="run(id)">
            {{ labels[id] }}
          </button>
        </template>
        <button :aria-label="t('关闭', 'Close')" @click="menu = ''"><X /></button>
      </div>
    </footer>
    <Dialog v-if="textOpen" :title="t('发送文本到设备', 'Send text to device')" @close="closeText()">
      <form class="stack" @submit.prevent="closeText(true)">
        <label class="field">
          {{ t('文本内容', 'Text') }}
          <textarea v-model="textValue" autofocus rows="4" />
        </label>
        <button class="btn primary" :disabled="!owned || !textValue">{{ t('发送', 'Send') }}</button>
      </form>
    </Dialog>
  </article>
</template>
<style scoped>
.tile {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 225px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 15px;
  overflow: hidden;
  box-shadow: var(--shadow);
}
.tile:fullscreen {
  width: 100vw;
  height: 100dvh;
  border: none;
  border-radius: 0;
}
header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  font-size: 13px;
}
header button {
  color: var(--primary);
  font-size: 12px;
}
.screen {
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
  flex: 1;
  min-height: 118px;
  overflow: hidden;
  background: #0b1120;
  color: #eef4ff;
}
video {
  display: block;
  position: absolute;
  object-fit: contain;
  width: 100%;
  height: 100%;
  outline: none;
}
video.turned {
  width: 100cqh;
  height: 100cqw;
}
.overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 15px;
  padding: 14px;
  text-align: center;
}
.overlay > svg.lucide {
  width: 46px;
  height: 46px;
  color: #8aa8d6;
  stroke-width: 1.35;
}
.compact .overlay {
  gap: 8px;
}
.compact .overlay > svg.lucide {
  width: 24px;
  height: 24px;
}
.control-dot {
  position: absolute;
  left: 10px;
  top: 10px;
  border-radius: 7px;
  background: #075645c9;
  padding: 3px 8px;
  pointer-events: none;
  font-size: 12px;
}
footer {
  position: relative;
  padding: 10px 12px;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: space-between;
  align-items: center;
}
.readout {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  white-space: nowrap;
  font: 12px/1.6 system-ui;
  color: var(--muted);
  overflow: auto;
}
.dock {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  max-width: 100%;
  margin-inline: auto;
  scrollbar-width: thin;
}
.dock button,
.popup button {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 9px;
  font-size: 13px;
  padding: 8px 10px;
  min-height: 38px;
}
.dock button:hover,
.popup button:hover,
.active {
  background: var(--soft);
  color: var(--primary);
}
.compact footer {
  padding: 4px;
}
.compact .dock button {
  padding: 7px;
  min-width: 32px;
}
.popup {
  position: absolute;
  right: 9px;
  bottom: calc(100% + 6px);
  display: grid;
  gap: 3px;
  max-height: min(45vh, 340px);
  overflow: auto;
  min-width: min(170px, 90%);
  padding: 5px;
  border-radius: 12px;
  background: var(--panel);
  border: 1px solid var(--border);
  box-shadow: 0 10px 35px #081a3933;
  z-index: 3;
}
.compact .popup {
  max-height: 153px;
}
@media (max-width: 720px) {
  footer {
    padding: 6px;
  }
  .compact .dock button,
  .dock button {
    min-height: 44px;
    flex-direction: column;
    font-size: 11px;
    min-width: 44px;
    padding: 6px;
    gap: 2px;
  }
  .readout {
    padding-inline: 7px;
  }
}
</style>

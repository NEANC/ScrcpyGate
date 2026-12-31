<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import {
  ArrowLeft,
  Bot,
  Camera,
  ChevronDown,
  ChevronUp,
  CircleStop,
  Ellipsis,
  House,
  Keyboard,
  Copy,
  LoaderCircle,
  Maximize,
  Minimize,
  Monitor,
  MonitorUp,
  MousePointerClick,
  Play,
  RotateCw,
  Square,
  X,
} from '@lucide/vue';
import { screenSize, type Screen } from '../media/pointer';
import { createViewer, type Viewer, type ViewerState } from '../media';
import { deviceFrame, request } from '../api';
import { errorText, session, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import SendText from './SendText.vue';
import { alasStatus as formatAlas, canControlDevice, deviceStatus, displayAngle, type MirrorDevice, type Orientation } from './model';

const props = defineProps<{
  device: MirrorDevice;
  grid: boolean;
  narrow?: boolean;
  hideHeader?: boolean;
  fps: number;
  orientation: Orientation;
  controlMode: boolean;
  syncNames?: string[];
  rtcWebCodecs?: boolean;
  watchAuto: boolean;
  fullscreenAuto: boolean;
  actions: string[];
  moreActions: string[];
  features: Record<string, boolean>;
  alasStatus?: string;
  alasDetails?: string[];
}>();
const emit = defineEmits<{
  stats: [summary: string];
  state: [state: ViewerState];
  control: [owned: boolean];
  ready: [viewer: Viewer];
  disposed: [];
  alas: [];
  open: [];
  toggleAuto: [];
  ratio: [value: number];
}>();
const screens: Record<string, Screen | null> = {};
const rtcMounted = ref(false);
const directMounted = ref(false);
const canvasMounted = ref(false);
const tile = ref<HTMLElement>(),
  stage = ref<HTMLElement>(),
  viewer = shallowRef<Viewer>();
const state = ref<ViewerState>('idle'),
  owned = ref(false),
  owner = ref(''),
  detail = ref('');
const fullscreen = ref(false),
  dockHidden = ref(false),
  sourceRatio = ref(16 / 9),
  viewportRatio = ref(1),
  manualAngle = ref<number>(),
  menu = ref(''),
  textOpen = ref(false);
const stats = ref<Record<string, unknown>>({});
const inspecting = defineModel<boolean>('inspecting', { default: false });
const canInspect = computed(() => !props.grid && props.features.status !== false && props.features.status_quality !== false);
watch(canInspect, value => { if (!value) inspecting.value = false; });
watch(inspecting, value => { if (!value) delete stats.value.cadence; });
const compact = computed(() => props.grid && !fullscreen.value);
watch(() => props.hideHeader, () => { menu.value = ''; });
const activeScreen = computed(() => {
  if (rtcMounted.value && stats.value.protocol === 'webrtc')
    return directMounted.value && stats.value.player === 'webcodecs' ? 'rtcCanvas' : 'rtc';
  return canvasMounted.value && stats.value.player === 'webcodecs' ? 'canvas' : 'ws';
});
const screenKinds = computed(() => [
  ...(rtcMounted.value ? ['rtc'] : []), 'ws', ...(canvasMounted.value ? ['canvas'] : []),
  ...(directMounted.value ? ['rtcCanvas'] : []),
]);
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
  watch: compact.value
    ? live.value ? t('停止预览', 'Stop preview') : t('开始预览', 'Preview')
    : live.value ? t('停止观看', 'Stop watching') : t('开始观看', 'Start watching'),
  acquire: owned.value ? t('释放控制', 'Release') : t('获取控制', 'Take control'),
  '@alas': 'ALAS',
  nav: t('导航', 'Navigation'),
  back: t('返回', 'Back'),
  home: t('主页', 'Home'),
  recent: t('多任务', 'Recents'),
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
  watch: live.value ? (compact.value ? Square : CircleStop) : Play,
  acquire: MousePointerClick,
  '@alas': Bot,
  back: ArrowLeft,
  home: House,
  recent: Copy,
  keyboard: Keyboard,
  fullscreen: fullscreen.value ? Minimize : Maximize,
  rotate: RotateCw,
  more: Ellipsis,
  shot: Camera,
}));
const navKeys = { back: 4, home: 3, recent: 187 };
const navActions = Object.keys(navKeys);
function expandActions(ids: string[]) {
  return ids.flatMap((id) => {
    if (id === 'acquire' && !allowed.value && !owned.value) return [];
    return id === 'nav' ? navActions : [id];
  });
}
const secondary = computed(() => expandActions(props.moreActions));
const visible = computed(() => props.actions.filter((id) =>
  (id !== 'acquire' || allowed.value || owned.value) && (id !== 'more' || secondary.value.length)));
const gridExtras = computed(() => visible.value.filter((id) =>
  id === 'fullscreen' || id === 'rotate' || id === 'text_input' || id === 'alt_keyboard' || (props.narrow && id === 'acquire')));
const gridMenu = computed(() => [...gridExtras.value, ...(visible.value.includes('more') ? secondary.value : [])]);
/** 只展示已知原因，避免在状态栏暴露服务端内部错误。 */
function fallbackLabel(code: unknown) {
  switch (code) {
    case 'disabled': return t('服务端已禁用', 'Disabled by server');
    case 'upstream_prepare': return t('上行准备失败', 'Upstream setup failed');
    case 'upstream_video': return t('上行视频失败', 'Upstream video failed');
    case 'upstream_ice': return t('上行 ICE 失败', 'Upstream ICE failed');
    case 'upstream_ice_timeout': return t('上行 ICE 超时', 'Upstream ICE timed out');
    case 'unsupported': return t('浏览器不支持', 'Unsupported browser');
    case 'unavailable': return t('服务不可用', 'Unavailable');
    case 'startup_timeout':
    case 'first_frame_timeout': return t('首帧超时', 'First frame timed out');
    case 'recovery_timeout': return t('恢复超时', 'Recovery timed out');
    case 'disconnected': return t('连接中断', 'Disconnected');
    case 'offer_failed':
    case 'answer_failed': return t('协商失败', 'Negotiation failed');
    case 'autoplay': return t('自动播放受限', 'Autoplay blocked');
    case 'track_failed': return t('视频轨道失败', 'Video track failed');
    case 'transform': return t('编码帧读取失败', 'Encoded frames unavailable');
    case 'failed': return t('连接失败', 'Connection failed');
    case 'canvas':
    case 'draw': return t('画面绘制失败', 'Drawing failed');
    case 'decoder':
    case 'decode': return t('解码失败', 'Decoding failed');
    case 'configure':
    case 'configuration': return t('解码配置失败', 'Decoder configuration failed');
    case 'startup_queue': return t('启动帧已过期', 'Startup frames expired');
    case 'epoch_changed': return t('视频源切换', 'Source changed');
    default: return t('已回退', 'Fallback');
  }
}

const direct = computed(() => stats.value.upstream
  ? stats.value.upstream === 'framebus' : props.device.videoSource === 'framebus');
const sourceLabel = computed(() => direct.value ? 'FrameBus' : props.device.framebus ? 'scrcpy' : '');

const diagnostics = computed(() => {
  const s = stats.value;
  return [
    sourceLabel.value,
    s.protocol,
    s.player,
    s.rtcFallback ? 'WebRTC → WS · ' + fallbackLabel(s.rtcFallback) : '',
    s.rtcDecoderFallback ? 'WebCodecs → video · ' + fallbackLabel(s.rtcDecoderFallback) : '',
    s.fallback ? 'WebCodecs → MSE · ' + fallbackLabel(s.fallback) : '',
    s.width && s.height ? s.width + '×' + s.height : '',
    s.kbps != null ? s.kbps + ' kbps' : '',
    s.fps != null ? s.fps + ' fps' : '',
    s.rttMs != null ? 'RTT ' + s.rttMs + ' ms' : '',
    s.behind ? t('画面积压', 'Video delayed') : '',
  ]
    .filter(Boolean)
    .join(' · ');
});

/** 未上报的阶段留空，避免把浏览器解码帧率误报成网关帧率。 */
const readings = computed(() => {
  const s = stats.value;
  const gateway = s.cadence as Record<string, number> | undefined;
  return [
    [t('编码目标', 'Encoder target'), gateway?.targetKbps, 'kbps'],
    [t('实际编码', 'Encoded video'), gateway?.encodedKbps, 'kbps'],
    [t('设备总出口', 'All viewers'), gateway?.egressKbps, 'kbps'],
    [t('本端接收', 'This viewer'), s.kbps, 'kbps'],
    [t('控制写入往返', 'Control write RTT'), s.controlMs, 'ms'],
    [t('操作至回执后首帧', 'Input to frame after receipt'), s.nextFrameMs, 'ms'],
    [t('上游积压增量', 'Upstream delay increase'), gateway?.sourceLagMs, 'ms'],
    [s.player === 'webcodecs' ? t('待绘制时长', 'Pending video') : t('播放缓冲', 'Playback buffer'), s.backlogMs, 'ms'],
    [t('网关帧率', 'Gateway'), gateway?.gatewayFrames, 'fps'],
    [t('接收帧率', 'Received'), s.rxFps, 'fps'],
    [t('解码帧率', 'Decoded'), s.decodeFps, 'fps'],
    [s.player === 'webcodecs' ? t('绘制帧率', 'Drawn') : t('呈现帧率', 'Presented'), s.presentFps, 'fps'],
    [t('网关最大帧间隔', 'Largest gateway gap'), gateway?.gatewayGapMs, 'ms'],
    [t('对应源帧时间差', 'Matching source PTS gap'), gateway?.sourcePtsGapMs, 'ms'],
    [t('往返时间', 'Round trip'), s.rttMs, 'ms'],
    [t('平均解码耗时', 'Mean decode time'), s.decodeMs, 'ms'],
    ...(s.protocol === 'webrtc' ? [
      [t('网络抖动', 'Network jitter'), typeof s.jitterMs === 'number' ? Math.round(s.jitterMs * 10) / 10 : undefined, 'ms'],
      ...(s.player === 'webcodecs' ? [[t('抖动缓冲耗时', 'Jitter buffer delay'), s.bufferMs, 'ms']] : []),
      [t('丢包率', 'Packet loss'), s.lossPct, '%'],
      [t('重传请求', 'Retransmission requests'), s.nack, 'NACK'],
    ] : []),
  ].map(([label, value, unit]) => ({ label: String(label), reading: Number.isFinite(value) ? value + ' ' + unit : '—' }));
});

// A lease granted on another device must never enable this tile.
function disabled(id: string) {
  if (direct.value && ['keyboard', 'text_input', 'alt_keyboard', 'notification_panel', 'settings_panel', 'collapse_panels'].includes(id)) return true;
  if (id === 'watch') return !live.value && !props.device.online;
  if (id === 'acquire') return !owned.value && (!allowed.value || !playing.value);
  if (['more', 'fullscreen', 'rotate', 'reset_view', '@alas', 'auto_control'].includes(id)) return false;
  return !playing.value || (id !== 'shot' && !owned.value);
}

// Apply transport changes without carrying RTT or throughput over from the retired transport.
function updateStats(value: Record<string, unknown>) {
  if ('session' in value || (value.protocol && value.protocol !== stats.value.protocol)) stats.value = {};
  if (Object.keys(value).some((k) => stats.value[k] !== value[k])) {
    Object.assign(stats.value, value);
    if (!props.grid) emit('stats', diagnostics.value);
  }
}

let firstPlayback = true;
// Only the first frame of an explicit watch can request an automatic lease.
function updateState(next: ViewerState, message = '') {
  state.value = next;
  detail.value = message;
  if (!live.value) firstPlayback = true;
  if (!live.value || next === 'retrying') {
    if (!props.grid) inspecting.value = false;
    stats.value = {};
    if (!props.grid) emit('stats', '');
  }
  emit('state', next);
  if (!playing.value) textOpen.value = false;
  if (playing.value && firstPlayback) {
    firstPlayback = false;
    if (!props.grid && props.watchAuto && allowed.value) void viewer.value?.acquire(false, true);
  }
}

// Confirm takeover of another connection even when it is signed in to this same account.
async function acquire() {
  if (!viewer.value || !allowed.value || !playing.value) return;
  const force = !!(owner.value || props.device.controller);
  if (force && (props.grid || !confirm(t('接管当前控制权？', 'Take over the current controller?')))) return;
  if (!(await viewer.value.acquire(force, !force))) toast(t('控制权暂不可用', 'Control is unavailable'), 'info');
}

// Keep the last known dimensions while a decoder is idle or switching transports.
function measureSource() {
  const v = screens[activeScreen.value];
  if (!v) return;
  const { width, height } = screenSize(v);
  if (width && height) sourceRatio.value = width / height;
}

const rotation = computed(() => manualAngle.value ?? displayAngle(props.orientation, sourceRatio.value, viewportRatio.value));
const ratio = computed(() => rotation.value % 180 ? 1 / sourceRatio.value : sourceRatio.value);
watch(rotation, angle => viewer.value?.setRotation(angle));
watch(ratio, value => emit('ratio', value));
watch(activeScreen, measureSource, { flush: 'post' });
watch(() => props.orientation, () => { manualAngle.value = undefined; });
// Grid layout depends on the emitted ratio, so only a single viewer may adapt to its stage.
watch([stage, () => props.orientation, () => props.grid], ([element, direction, grid], _, cleanup) => {
  viewportRatio.value = 1;
  if (!element || grid || direction !== 'auto' || !window.ResizeObserver) return;
  const observer = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    if (width && height) viewportRatio.value = width / height;
  });
  observer.observe(element);
  cleanup(() => observer.disconnect());
});

// A fullscreen profile is temporary. The gateway decides whether other viewers prevent a change.
async function syncFullscreen() {
  const active = document.fullscreenElement === tile.value;
  if (active === fullscreen.value) return;
  fullscreen.value = active;
  menu.value = '';
  dockHidden.value = false;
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

const previewUrl = ref('');
const fetching = ref(false);
const canPreview = computed(() => compact.value && session.is_admin && props.device.framebus &&
  props.device.state !== 'disabled' && props.device.permission && !live.value &&
  (visible.value.includes('watch') || gridMenu.value.includes('watch')));
let pending: AbortController | undefined;
function clearPreview() {
  pending?.abort();
  pending = undefined;
  fetching.value = false;
  previewUrl.value = '';
}
watch([canPreview, () => props.device.id], clearPreview);
onBeforeUnmount(clearPreview);

async function previewFrame() {
  if (!canPreview.value || fetching.value) return;
  clearPreview();
  const task = new AbortController();
  pending = task;
  fetching.value = true;
  try {
    const image = await deviceFrame(props.device.id, undefined, task.signal);
    // The page only permits self and data: images. The preview is a bounded JPEG.
    const src = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(image);
    });
    if (pending === task) previewUrl.value = src;
  } catch {
    if (!task.signal.aborted) toast(t('取图失败，可使用实时预览', 'Frame unavailable. Try live preview.'), 'error');
  } finally {
    if (pending === task) fetching.value = false;
  }
}

async function screenshot() {
  const v = screens[activeScreen.value];
  if (!v || !playing.value) return;
  const clientId = viewer.value?.clientId;
  let blob: Blob | null = null;
  if (props.device.framebus && clientId) {
    try {
      blob = await deviceFrame(props.device.id, clientId);
    } catch {
      // A missing local socket must not disable the original video screenshot.
    }
    if (!playing.value || viewer.value?.clientId !== clientId) return;
  }
  if (!blob) {
    const { width, height } = screenSize(v);
    if (!width || !height) return;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')?.drawImage(v, 0, 0);
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  }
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
  if (id === 'more') {
    menu.value = menu.value === id ? '' : id;
    return;
  }
  menu.value = '';
  try {
    switch (id) {
      case 'back':
      case 'home':
      case 'recent':
        return v.key(navKeys[id]);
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
        manualAngle.value = undefined;
        return;
      case 'rotate':
        manualAngle.value = (rotation.value + 90) % 360;
        return;
      case 'auto_control':
        return emit('toggleAuto');
      case 'shot':
        return await screenshot();
    }
  } catch (e) {
    toast(errorText(e), 'error');
  }
}

/** 从当前设备发送一次，由同一条输入路径分发给选中的同步目标。 */
function sendText(text: string) {
  if (!direct.value && owned.value && playing.value) viewer.value?.text(text);
  textOpen.value = false;
}

// Keep the decoder mounted after its first frame. A static Android screen may never send another.
async function mountRtc(mount: boolean) {
  rtcMounted.value = mount;
  directMounted.value = mount && !!props.rtcWebCodecs;
  if (!mount) return;
  await nextTick();
  return screens.rtc as HTMLVideoElement;
}

/** Canvas 仅在原生解码期间挂载，出图前继续显示原来的画面。 */
async function mountCanvas(mount: boolean) {
  canvasMounted.value = mount;
  if (!mount) return;
  await nextTick();
  return screens.canvas as HTMLCanvasElement;
}

watch(allowed, (ok) => {
  if (!ok) viewer.value?.release();
});
onMounted(() => {
  viewer.value = createViewer(screens.ws as HTMLVideoElement, {
    mountCanvas,
    mountRtc,
    rtcCanvas: () => screens.rtcCanvas as HTMLCanvasElement | undefined,
    deviceId: props.device.id,
    grid: props.grid,
    fps: props.grid ? props.fps : undefined,
    onState: updateState,
    onStats: updateStats,
    inspecting: () => canInspect.value && inspecting.value,
    onNotice: (message) => toast(message, 'error'),
    onControl: (ok, name) => {
      owned.value = ok;
      owner.value = name || '';
      if (!ok) {
        menu.value = '';
        textOpen.value = false;
      }
      emit('control', ok);
    },
  });
  viewer.value.setRotation(rotation.value);
  emit('ratio', ratio.value);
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
    :class="{ compact, playing, owned, synced: !!syncNames, bare: compact && hideHeader }"
    :style="{ '--ratio': ratio }"
    @fullscreenchange="syncFullscreen"
    @keydown.esc="menu = ''"
    @focusout="!($event.currentTarget as HTMLElement).contains($event.relatedTarget as Node) && (menu = '')"
  >
    <slot v-if="compact" />
    <header v-if="compact && !hideHeader">
      <i :class="{ online: device.online }" :title="deviceStatus(device)" />
      <strong class="truncate" :title="device.name">{{ device.name }}</strong>
      <span class="truncate">{{ device.online && sourceLabel ? sourceLabel : deviceStatus(device) }}</span>
      <small v-if="alasStatus" class="alas-state" :data-state="alasStatus"
        :title="alasDetails?.join('\n')" :aria-label="'ALAS · ' + formatAlas(alasStatus)">
        <Bot /><b>{{ formatAlas(alasStatus) }}</b>
      </small>
      <button v-if="!narrow && visible.includes('acquire')" data-action="acquire" :disabled="disabled('acquire')"
        :title="labels.acquire" :aria-label="labels.acquire" :class="{ active: owned }" @click="run('acquire')">
        <MousePointerClick />
      </button>
      <button v-if="visible.includes('watch')" data-action="watch" :disabled="disabled('watch')"
        :class="{ stop: live }" :title="labels.watch" :aria-label="labels.watch" @click="run('watch')">
        <component :is="icons.watch" />
      </button>
      <button data-action="open" :title="t('打开', 'Open')" :aria-label="t('打开', 'Open')" @click="$emit('open')">
        <MonitorUp />
      </button>
      <button v-if="gridMenu.length" :data-action="visible.includes('more') ? 'more' : 'grid-tools'" :title="labels.more" :aria-label="labels.more"
        :aria-expanded="!!menu" @click="run('more')"><Ellipsis /></button>
    </header>
    <div ref="stage" class="stage" @pointerdown="menu = ''">
      <div class="screen">
        <component
          v-for="kind in screenKinds"
          :is="kind === 'ws' || kind === 'rtc' ? 'video' : 'canvas'"
          :key="kind"
          :ref="(node: unknown) => { screens[kind] = node as Screen | null }"
          v-bind="kind === 'ws' || kind === 'rtc' ? { autoplay: true, muted: true, playsinline: true } : {}"
          :tabindex="kind === activeScreen ? 0 : -1"
          :aria-hidden="kind !== activeScreen"
          :aria-label="kind === activeScreen ? t('设备画面', 'Device screen') + ' ' + device.name : undefined"
          :class="{ turned: rotation % 180 !== 0, 'pointer-events-none opacity-0': kind !== activeScreen }"
          :style="{ transform: 'rotate(' + rotation + 'deg)' }"
          @resize="kind === activeScreen && measureSource()"
        />
        <img v-if="previewUrl && canPreview" class="still" :src="previewUrl" :alt="device.name" />
        <button v-if="canPreview" data-action="frame" class="frame" :disabled="fetching" @click="previewFrame"
          :title="t('FrameBus 单帧预览', 'FrameBus still preview')">
          <LoaderCircle v-if="fetching" class="spin" /><Camera v-else />
          {{ previewUrl ? t('刷新静帧', 'Refresh still') : t('单帧预览', 'Still preview') }}
        </button>
        <div v-if="!playing && !(previewUrl && canPreview)" class="overlay">
          <LoaderCircle v-if="live" class="spin" />
          <Monitor v-else />
          <strong :class="{ 'text-sm': grid }">{{ status }}</strong>
          <button v-if="!compact && !live && actions.includes('watch') && device.online" class="btn primary" @click="run('watch')">
            <Play />
            {{ state === 'error' ? t('重试', 'Retry') : labels.watch }}
          </button>
        </div>
        <span v-if="owned && compact" class="control-dot">
          {{ syncNames ? t('同步中', 'Synced') : t('控制中', 'In control') }}
        </span>
      </div>
    </div>
    <footer v-if="compact || visible.length">
      <div v-if="fullscreen && !dockHidden && features.status !== false" class="readout">
        <strong v-if="features.status_control !== false">
          {{ owned ? t('控制中', 'In control') : owner || device.controller || t('仅观看', 'View only') }}
        </strong>
        <button v-if="canInspect" data-action="diagnostics" aria-haspopup="dialog"
          :title="t('投屏诊断', 'Stream diagnostics')" @click="inspecting = true">{{ diagnostics }}</button>
        <span v-else-if="features.status_quality !== false">{{ diagnostics }}</span>
      </div>
      <div v-if="!compact && !dockHidden" class="dock">
        <template v-for="id in visible" :key="id">
          <div v-if="id === 'nav'" role="group" data-action="nav" :aria-label="labels.nav">
            <button v-for="key in navActions" :key="key" :data-action="key" :disabled="disabled(key)"
              :aria-label="labels[key]" :title="labels[key]" @click="run(key)">
              <component :is="icons[key]" /><span class="caption">{{ labels[key] }}</span>
            </button>
          </div>
          <button v-else
            type="button"
            :data-action="id"
            :disabled="disabled(id)"
            :class="{ active: menu === id || (id === 'acquire' && owned), stop: id === 'watch' && live }"
            :data-state="id === '@alas' ? alasStatus : undefined"
            :title="labels[id]"
            :aria-label="labels[id]"
            @click="run(id)"
          >
            <component :is="icons[id]" v-if="icons[id]" />
            <span :class="{ caption: icons[id] }">{{ labels[id] }}</span>
            <small v-if="id === 'rotate'">{{ rotation }}°</small>
            <small v-if="id === 'fullscreen' && !fullscreen">{{ t('窗口', 'Window') }}</small>
            <small v-if="id === '@alas' && alasStatus">{{ formatAlas(alasStatus) }}</small>
          </button>
        </template>
      </div>
      <button v-if="!compact" class="toggle" :aria-expanded="!dockHidden"
        :aria-label="dockHidden ? t('显示工具栏', 'Show toolbar') : t('隐藏工具栏', 'Hide toolbar')"
        @click="dockHidden = !dockHidden; menu = ''">
        <ChevronUp v-if="dockHidden" /><ChevronDown v-else />
      </button>
      <div v-if="menu" class="popup" role="group">
        <div v-if="compact && alasDetails?.length" class="alas-details">
          <strong>ALAS</strong>
          <div v-for="item in alasDetails" :key="item">{{ item }}</div>
        </div>
        <button v-for="id in compact ? gridMenu : secondary" :key="id" :data-action="id" :disabled="disabled(id)" @click="run(id)">
          <component :is="icons[id]" v-if="icons[id]" />{{ labels[id] }}
        </button>
        <button :aria-label="t('关闭', 'Close')" @click="menu = ''"><X /></button>
      </div>
    </footer>
    <Dialog v-if="canInspect && inspecting" :title="t('投屏诊断', 'Stream diagnostics')" @close="inspecting = false">
      <div class="stack">
        <p>{{ diagnostics }}</p>
        <dl class="readings">
          <div v-for="item in readings" :key="item.label">
            <dt>{{ item.label }}</dt><dd>{{ item.reading }}</dd>
          </div>
        </dl>
        <small class="muted">{{ t('回执表示网关已写入控制指令。后续首帧可能与操作无关。静止画面可能没有新帧，横线表示暂无数据。', 'A receipt confirms the gateway wrote the command. The next frame may be unrelated. A still screen may produce no frames. A dash means no sample is available.') }}</small>
      </div>
    </Dialog>
    <SendText v-if="textOpen" :recipients="syncNames ?? [device.name]" @close="textOpen = false" @send="sendText" />
  </article>
</template>
<style scoped>
.tile {
  position: relative;
  container: viewer / inline-size;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  gap: 8px;
}
.compact {
  padding: 4px;
  gap: 5px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 11px;
}
.compact.bare { padding: 0; gap: 0; overflow: hidden; }
.compact.playing {
  border-color: var(--blue);
  box-shadow: 0 10px 28px -14px #007aff73;
}
.compact.owned {
  box-shadow: inset 0 0 0 1px var(--solid);
}
.compact.synced {
  border-color: var(--sync-color);
  box-shadow: inset 0 0 0 1px var(--sync-color);
}
.synced .control-dot { background: var(--sync-color); }
.tile:fullscreen {
  width: 100vw;
  height: 100dvh;
  background: #000;
}
header {
  display: flex;
  align-items: center;
  flex: none;
  gap: 3px;
  padding-left: 4px;
  height: var(--tile-header, 28px);
  font-size: var(--ui-font);
}
header strong { margin: 0 4px; }
header i {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--muted);
}
header i.online {
  background: #34c759;
  box-shadow: 0 0 0 3px #34c75929;
}
header span {
  margin-left: auto;
  color: var(--muted);
  font-size: var(--ui-meta);
}
.alas-state {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: 3px;
  padding: 3px 5px;
  border-radius: 6px;
  color: var(--muted);
  background: color-mix(in srgb, currentColor 10%, transparent);
  font-size: var(--ui-meta);
}
.alas-state svg.lucide { width: 15px; height: 15px; }
.alas-state[data-state='running'] { color: var(--success); }
.alas-state:is([data-state='paused'], [data-state='waiting'], [data-state='updating']) { color: var(--warning); }
.alas-state:is([data-state='error'], [data-state='missing'], [data-state='disconnected']) { color: var(--danger); }
.alas-details {
  font-size: var(--ui-meta);
  padding: 4px 6px;
  overflow-wrap: anywhere;
  border-bottom: 1px solid var(--border);
}
header button {
  flex: none;
  display: grid;
  place-items: center;
  width: min(var(--tile-header, 28px), 22cqw);
  height: 100%;
  border-radius: 6px;
  color: var(--primary);
}
.stage {
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
  flex: 1;
  min-height: 0;
  padding: 9px;
}
.screen {
  position: relative;
  container-type: size;
  display: grid;
  place-items: center;
  width: min(100cqw, 100cqh * var(--ratio));
  aspect-ratio: var(--ratio);
  overflow: hidden;
  border-radius: 8px;
  background: var(--bg);
  box-shadow: 0 0 0 8px var(--bg), 0 0 0 9px var(--border), 0 7px 26px 9px #00000018;
}
.compact .stage, :fullscreen .stage {
  padding: 0;
}
.compact .screen, :fullscreen .screen {
  box-shadow: none;
}
:fullscreen .screen {
  border-radius: 0;
  background: #000;
  color: #fff;
}
:is(video, canvas) {
  display: block;
  position: absolute;
  max-width: none;
  max-height: none;
  object-fit: contain;
  width: 100%;
  height: 100%;
  outline: none;
}
/* The input handler owns touch gestures only while the device is under control. */
.compact:not(.owned) :is(video, canvas) { touch-action: auto !important; }
.tile:not(.playing) :is(video, canvas) {
  opacity: 0;
}
:is(video, canvas):focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
:is(video, canvas).turned {
  width: 100cqh;
  height: 100cqw;
}
.still { position: absolute; width: 100%; height: 100%; object-fit: contain; }
.frame {
  position: absolute;
  right: 6px;
  bottom: 6px;
  z-index: 1;
  display: flex;
  gap: 5px;
  align-items: center;
  padding: 4px 8px;
  border-radius: 6px;
  background: #172333db;
  color: white;
  font-size: var(--ui-meta);
}
.frame svg.lucide { width: 15px; height: 15px; }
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
  overflow: auto;
  overflow-wrap: anywhere;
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
  color: #fff;
  padding: 3px 8px;
  pointer-events: none;
  font-size: var(--ui-meta);
}
footer {
  position: relative;
  display: flex;
  justify-content: center;
  align-items: center;
}
:fullscreen footer {
  position: absolute;
  inset: auto 8px calc(10px + env(safe-area-inset-bottom));
  pointer-events: none;
}
:fullscreen footer > * {
  pointer-events: auto;
}
.readings { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.readings div { padding: 10px 12px; background: var(--hover); border-radius: 10px; }
.readings dt { font-size: var(--ui-meta); color: var(--muted); }
.readings dd { margin: 4px 0 0; font-weight: 600; font-variant-numeric: tabular-nums; }
.readout {
  position: absolute;
  bottom: calc(100% + 6px);
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 8px;
  background: var(--panel);
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  white-space: nowrap;
  font: var(--ui-meta)/1.6 system-ui;
  color: var(--muted);
  overflow: auto;
}
.dock {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  max-width: calc(100% - 112px);
  min-height: 54px;
  padding: 4px 6px;
  scrollbar-width: none;
  background: color-mix(in srgb, var(--panel) 94%, transparent);
  backdrop-filter: blur(14px);
  border: 1px solid var(--border);
  border-radius: 20px;
  box-shadow: 0 10px 28px #0000001a;
}
.dock button,
.popup button {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border-radius: 8px;
  font-size: var(--ui-meta);
  font-weight: var(--ui-weight);
  padding: 0 8px;
  min-height: 32px;
  white-space: nowrap;
}
.dock svg.lucide {
  width: 14px;
  height: 14px;
}
.dock button {
  position: relative;
  min-width: 44px;
}
.dock [data-action='nav'] { display: contents; }
.dock button:first-child { border-radius: 13px 8px 8px 13px; }
.dock > button:not(:first-child, [data-action='rotate']), .dock [data-action='back'] {
  margin-left: 10px;
}
.dock > button:not(:first-child, [data-action='rotate'])::before, .dock [data-action='back']::before {
  content: '';
  position: absolute;
  left: -7px;
  height: 16px;
  border-left: 1px solid var(--border);
  opacity: .65;
}
.dock small {
  font-size: var(--ui-meta);
  font-weight: 400;
}
header button:hover:enabled,
.dock button:hover:enabled,
.popup button:hover:enabled,
.active {
  background: var(--soft);
  color: var(--primary);
}
.dock [data-action='acquire']:enabled:not(.active) {
  background: var(--solid);
  color: white;
  box-shadow: 0 4px 14px #007aff38;
}
.dock [data-state='running'] {
  color: var(--success);
  background: #30d1581f;
}
.dock [data-state]:is([data-state='error'], [data-state='missing'], [data-state='disconnected']),
.dock .stop, header .stop {
  color: var(--danger);
  background: #ff453a1a;
  border-color: #ff453a55;
}
.toggle {
  position: absolute;
  right: 0;
  bottom: 0;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  border: 5px solid var(--panel);
  background: #64a9f8;
  color: white;
  box-shadow: 0 2px 12px #0002;
}
.toggle:hover { background: var(--blue); }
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
.compact footer { display: contents; }
.compact .popup {
  max-width: min(260px, 90%);
  top: calc(var(--tile-header, 28px) + 8px);
  bottom: auto;
  max-height: calc(100% - var(--tile-header, 28px) - 12px);
}
@container viewer (max-width: 970px) {
  .dock .caption, .dock small, .dock button::before { display: none; }
  .dock button:nth-child(n) { margin-left: 0; }
  .dock [data-state]::after {
    content: '';
    position: absolute;
    top: 6px;
    right: 7px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: currentColor;
  }
}
:fullscreen .dock :is(.caption, small), :fullscreen .dock button::before { display: none; }
:fullscreen .dock button:nth-child(n) { margin-left: 0; }
@container viewer (max-width: 620px) {
  .dock { max-width: calc(100% - 52px); margin-right: auto; gap: 2px; }
  .dock button { min-width: 38px; }
}
@container viewer (max-width: 280px) {
  header span { display: none; }
  header strong { margin-right: auto; }
}
@container viewer (max-width: 265px) {
  .alas-state b { display: none; }
  .alas-state { padding: 2px; }
}
/* Preserve distinguishing suffixes such as device numbers when names are truncated. */
@container viewer (max-width: 190px) {
  header strong { direction: rtl; text-align: left; }
}
@container viewer (max-width: 160px) {
  header { gap: 1px; padding-left: 2px; }
  header button { width: min(24px, 20cqw); }
  .alas-state { padding: 0; background: none; }
  header strong { margin-left: 2px; font-size: var(--ui-meta); }
}
@media (pointer: coarse), (max-width: 720px) {
  .dock button, .popup button { min-height: 44px; }
  .stage { padding: 5px; }
  .screen { box-shadow: 0 0 0 4px var(--bg), 0 0 0 5px var(--border); }
}
</style>

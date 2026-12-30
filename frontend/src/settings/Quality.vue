<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Plus, RefreshCw, RotateCcw, Save, Trash2 } from '@lucide/vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import Runtime from './Runtime.vue';

interface Preset {
  id: string;
  name: string;
  display_name?: string;
  width: number;
  height: number;
  max_fps: number;
  bitrate_mbps: number;
  builtin: boolean;
  enabled: boolean;
  fullscreen_only: boolean;
}
// These names and units come from the gateway's viewer policy, not the device encoder.
const policyFields = {
  max_session_minutes: ['单次观看上限（分钟）', 'Session limit (min)'],
  control_idle_minutes: ['空闲释放控制权（分钟）', 'Release idle control (min)'],
  viewer_idle_minutes: ['无操作停止观看（分钟）', 'Stop idle viewing (min)'],
  viewer_grid_idle_enabled: ['总控台应用空闲限制', 'Apply idle limit in console'],
  viewer_hidden_stop_enabled: ['页面隐藏后停止观看', 'Stop when hidden'],
  viewer_hidden_stop_minutes: ['隐藏等待（分钟）', 'Hidden delay (min)'],
  viewer_stop_settings_synced: ['失焦时沿用隐藏策略', 'Use hidden policy when unfocused'],
  viewer_blur_stop_enabled: ['窗口失焦后停止观看', 'Stop when unfocused'],
  viewer_blur_stop_minutes: ['失焦等待（分钟）', 'Unfocused delay (min)'],
  viewer_focus_enabled: ['启用焦点检测', 'Track focus'],
  viewer_focus_grace_seconds: ['焦点宽限（秒）', 'Focus grace (s)'],
  viewer_focus_reset_seconds: ['焦点重置（秒）', 'Focus reset (s)'],
  viewer_focus_timeout_seconds: ['焦点超时（秒）', 'Focus timeout (s)'],
  viewer_control_renew_enabled: ['控制操作续期', 'Renew on input'],
  viewer_warning_seconds: ['提前提醒（秒）', 'Warning lead time (s)'],
} as const;
type PolicyKey = keyof typeof policyFields;
const policyKeys = Object.keys(policyFields) as PolicyKey[];
interface Catalog extends Partial<Record<PolicyKey, boolean | number>> {
  presets: Preset[];
  stored_profiles?: Record<string, { width?: number; height?: number }>;
  preset?: Preset;
  default_preset_id: string;
  fullscreen_profile: string;
  enabled_presets: string[];
  enabled_stream_modes: string[];
  stream_modes: string[];
  max_size_limit: number;
  min_preset_max_size: number;
  max_preset_max_size: number;
  fullscreen_min_max_size: number;
  bandwidth_preset: string;
  bandwidth_presets: { key: string; label: string }[];
  resolution_cap_options: { label: string; value: number }[];
}
interface Status {
  updatedAt: number;
  devices: { device_id: string; device_name: string; running: boolean; mode: string }[];
  clients: { device_name: string; username: string; has_control: boolean; queue_size: number; drops: number }[];
  status: {
    status: string;
    mode: string;
    clientCount: number;
    queueFrames: number;
    queueBytes: number;
    droppedFrames: number;
    message: string;
    recovery: string;
  };
  restarted?: { device_id: string }[];
  deferred?: { device_id: string; viewer_count?: number }[];
  failed?: { device_id: string }[];
}
const tab = ref(new URLSearchParams(location.search).has('group') ? 'runtime' : ({ '#transport': 'transport', '#stop': 'stop', '#runtime': 'runtime' } as Record<string, string>)[location.hash] ?? 'quality');
const tabs = computed(() => ({ quality: t('画质档位', 'Video presets'), transport: t('传输链路', 'Transport'), stop: t('自动停止策略', 'Auto-stop'), runtime: t('运行设置', 'Runtime settings') }));
const data = ref<Catalog>();
const status = ref<Status>();
const statusError = ref('');
const statusBusy = ref(false);
const runtime = ref<InstanceType<typeof Runtime>>();
const original = ref<ReturnType<typeof settings>>();
const initialPolicy = ref<Partial<Record<PolicyKey, boolean | number>>>({});
const policyChanges = computed(() => Object.fromEntries(
  policyKeys.filter(key => data.value?.[key] !== initialPolicy.value[key]).map(key => [key, data.value?.[key]]),
));
const busy = ref(false);
const failure = ref('');
const presetError = ref('');
const edit = ref<Preset>();
const creating = ref(false);
const form = ref({ name: '', width: 1280, height: 720, max_fps: 30, bitrate_mbps: 3, fullscreen_only: false });
const catalogChanged = computed(() => !!data.value && JSON.stringify(settings()) !== JSON.stringify(original.value));
const changed = computed(() => catalogChanged.value || Object.keys(policyChanges.value).length > 0);
const enabledModes = computed(() => data.value?.stream_modes ?? []);

// Build the exact supported catalog payload and compare it with the loaded baseline.
function settings() {
  const d = data.value!;
  return {
    default_preset_id: d.default_preset_id,
    fullscreen_profile: d.fullscreen_profile,
    enabled_presets: [...d.enabled_presets],
    enabled_stream_modes: [...d.enabled_stream_modes],
    max_size_limit: d.max_size_limit,
    bandwidth_preset: d.bandwidth_preset,
  };
}

// Keep the catalog and policy baselines in sync after a successful write.
function acceptCatalog(catalog: Catalog) {
  failure.value = '';
  data.value = catalog;
  original.value = settings();
  initialPolicy.value = Object.fromEntries(policyKeys.map(key => [key, catalog[key]]));
}

// Read the authoritative catalog before presenting editable controls.
async function load() {
  failure.value = '';
  busy.value = true;
  try {
    acceptCatalog(await request<Catalog>('/api/admin/video/presets'));
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
  await refreshStatus();
}

// Query transport and viewer diagnostics independently from editable settings.
async function refreshStatus() {
  statusBusy.value = true;
  statusError.value = '';
  try {
    status.value = await request<Status>('/api/admin/video/status');
  } catch (e) {
    statusError.value = errorText(e);
  } finally {
    statusBusy.value = false;
  }
}

// Restart active transports only after confirmation and show deferred viewers.
async function restart() {
  if (
    !confirm(
      t(
        '立即重启所有正在投屏的传输？多人观看的会话可能延迟重启。',
        'Restart all active transports now? Sessions with multiple viewers may be deferred.',
      ),
    )
  )
    return;
  statusBusy.value = true;
  statusError.value = '';
  try {
    status.value = await request<Status>('/api/admin/video/restart', { method: 'POST' });
    const deferred = status.value.deferred?.length ?? 0;
    const failed = status.value.failed?.length ?? 0;
    toast(
      failed
        ? t('部分投屏重启失败', 'Some streams failed to restart')
        : deferred
          ? t('部分会话因多人观看而延迟重启', 'Some sessions were deferred for active viewers')
          : t('投屏传输已重启', 'Transports restarted'),
      failed ? 'error' : deferred ? 'info' : 'success',
    );
  } catch (e) {
    statusError.value = errorText(e);
  } finally {
    statusBusy.value = false;
  }
}

// Save catalog-level choices through server allowlist validation.
async function save() {
  if (!changed.value || busy.value) return;
  if (!data.value!.enabled_presets.length || !data.value!.enabled_stream_modes.length) {
    failure.value = t('至少启用一个画质预设和一种传输方式', 'Enable at least one preset and one transport');
    return;
  }
  busy.value = true;
  failure.value = '';
  try {
    const catalog = catalogChanged.value ? settings() : {};
    acceptCatalog(await request<Catalog>('/api/admin/video', { method: 'PUT', body: { ...catalog, ...policyChanges.value } }));
    toast(t('画质设置已保存', 'Video settings saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Open a custom profile with values copied from the selected catalog entry.
function openPreset(preset?: Preset) {
  presetError.value = '';
  const stored = preset && data.value?.stored_profiles?.[preset.id];
  edit.value = preset;
  creating.value = !preset;
  form.value = preset
    ? {
        name: preset.name,
        width: stored?.width ?? preset.width,
        height: stored?.height ?? preset.height,
        max_fps: preset.max_fps,
        bitrate_mbps: preset.bitrate_mbps,
        fullscreen_only: preset.fullscreen_only,
      }
    : { name: '', width: 1280, height: 720, max_fps: 30, bitrate_mbps: 3, fullscreen_only: false };
}

// Clear both editor modes so cancellation also closes a new preset.
function closePreset() {
  edit.value = undefined;
  creating.value = false;
  presetError.value = '';
}

// Create or update one validated preset without changing unrelated catalog fields.
async function savePreset() {
  if (busy.value || !data.value) return;
  const { name, width, height, fullscreen_only } = form.value;
  if (!name.trim()) {
    presetError.value = t('请输入预设名称', 'Enter a preset name');
    return;
  }
  const edge = Math.max(width, height);
  const min = fullscreen_only ? data.value.fullscreen_min_max_size : data.value.min_preset_max_size;
  const max = data.value.max_preset_max_size;
  if (edge < min || edge > max) {
    presetError.value = t(`长边须为 ${min} 至 ${max} 像素。`, `The longer edge must be ${min} to ${max} pixels.`);
    return;
  }
  const id = edit.value?.id;
  const url = id ? '/api/admin/video/presets/' + encodeURIComponent(id) : '/api/admin/video/presets';
  busy.value = true;
  presetError.value = '';
  try {
    const result = await request<Catalog>(url, { method: id ? 'PUT' : 'POST', body: form.value });
    closePreset();
    acceptCatalog(result);
    toast(result.preset?.enabled === false
      ? t('预设已保存，启用后才可使用', 'Preset saved. Enable it to make it available.')
      : t('预设已保存', 'Preset saved'), 'success');
  } catch (e) {
    presetError.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Confirm destructive catalog operations before sending them to the server.
async function removePreset(preset: Preset) {
  if (!confirm(t('删除预设「' + preset.name + '」？', 'Delete preset “' + preset.name + '”?'))) return;
  busy.value = true;
  try {
    acceptCatalog(await request<Catalog>('/api/admin/video/presets/' + encodeURIComponent(preset.id), { method: 'DELETE' }));
    toast(t('预设已删除', 'Preset deleted'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Restore built-in preset numbers while leaving the rest of the catalog unchanged.
async function resetPreset(preset: Preset) {
  if (!confirm(t('恢复「' + preset.name + '」的默认画质？', 'Restore default settings for “' + preset.name + '”?')))
    return;
  busy.value = true;
  try {
    acceptCatalog(await request<Catalog>('/api/admin/video/presets/' + encodeURIComponent(preset.id) + '/reset', {
      method: 'POST',
    }));
    toast(t('预设已恢复默认值', 'Preset defaults restored'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void load();
});
</script>
<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>{{ t('画质与传输', 'Video & transport') }}</h1>
        <p>{{ t('全局编码、预设和连接参数', 'Global encoding, presets, and transport') }}</p>
      </div>
      <button class="btn" :disabled="busy" @click="load">
        <RefreshCw :class="{ spin: busy }" />
        {{ t('刷新', 'Refresh') }}
      </button>
    </header>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <nav class="tabs" :aria-label="t('画质与传输','Video & transport')">
      <button v-for="(title, id) in tabs" :key="id" :aria-pressed="tab === id" @click="tab = id">{{ title }}</button>
    </nav>
    <section v-show="tab === 'transport'" class="card stack">
      <header class="page-head">
        <div>
          <h2>{{ t('传输状态', 'Transport status') }}</h2>
          <p class="muted">{{ status?.status?.message || t('载入运行会话指标', 'Live stream metrics') }}</p>
        </div>
        <div class="actions">
          <button class="btn" :disabled="statusBusy" @click="refreshStatus">
            <RefreshCw :class="{ spin: statusBusy }" />
            {{ t('刷新', 'Refresh') }}
          </button>
          <button class="btn" :disabled="statusBusy" @click="restart">
            {{ t('立即重启', 'Restart now') }}
          </button>
        </div>
      </header>
      <p v-if="statusError" class="error" role="alert">{{ statusError }}</p>
      <div v-if="status?.status" class="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div class="tag" :class="status.status.status === 'healthy' ? 'success' : 'warning'">
          {{ t('状态', 'State') }} · {{ status.status.status }}
        </div>
        <div class="tag">{{ t('传输', 'Transport') }} · {{ status.status.mode }}</div>
        <div class="tag">{{ t('观看端', 'Viewers') }} · {{ status.status.clientCount }}</div>
        <div class="tag">{{ t('排队帧', 'Queued frames') }} · {{ status.status.queueFrames }}</div>
        <div class="tag">{{ t('排队数据', 'Queued data') }} · {{ Math.round(status.status.queueBytes) }} KB</div>
        <div class="tag">{{ t('丢帧', 'Dropped frames') }} · {{ status.status.droppedFrames }}</div>
        <div class="tag">{{ t('恢复', 'Recovery') }} · {{ t(status.status.recovery) }}</div>
      </div>
      <p v-if="status?.deferred?.length" class="tag warning">
        {{ t('等待观看者离开后重启', 'Restart deferred until viewers leave') }} · {{ status.deferred.length }}
      </p>
      <div v-if="status?.clients.length" class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{{ t('设备', 'Device') }}</th>
              <th>{{ t('用户', 'User') }}</th>
              <th>{{ t('控制权', 'Control') }}</th>
              <th>{{ t('排队帧', 'Queued frames') }}</th>
              <th>{{ t('丢帧', 'Drops') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(client, index) in status.clients" :key="index">
              <td>{{ client.device_name }}</td>
              <td>{{ client.username }}</td>
              <td>{{ client.has_control ? t('控制中', 'Controlling') : t('观看中', 'Watching') }}</td>
              <td>{{ client.queue_size }}</td>
              <td>{{ client.drops }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="muted">{{ t('当前没有活动观看端。', 'No active viewers.') }}</p>
    </section>
    <div v-if="data" v-show="tab === 'quality' || tab === 'stop'" class="catalog" :class="{ policy: tab === 'stop' }">
    <form class="card stack" @submit.prevent="save">
      <template v-if="tab === 'stop'">
        <h2>{{ tabs.stop }}</h2>
        <p class="muted">{{ t('观看上限设为 0 表示不限时。停止观看不会停止 ALAS。', 'A session limit of 0 is unlimited. Ending a viewer does not stop ALAS.') }}</p>
        <template v-for="key in policyKeys" :key="key">
          <label v-if="data[key] != null && !(data.viewer_stop_settings_synced && key.startsWith('viewer_blur_'))" class="field">
            {{ t(policyFields[key][0], policyFields[key][1]) }}
            <input v-if="typeof data[key] === 'boolean'" v-model="data[key]" type="checkbox" role="switch" class="switch" :name="key" />
            <input v-else v-model.number="data[key]" type="number" min="0" max="86400" step="1" required :name="key" />
          </label>
        </template>
      </template>
      <template v-else>
      <h2>{{ t('参数配置', 'Parameters') }}</h2>
      <div class="form-grid">
        <label class="field">
          {{ t('默认预设', 'Default preset') }}
          <select v-model="data.default_preset_id" name="default">
            <option v-for="p in data.presets.filter((p) => !p.fullscreen_only)" :key="p.id" :value="p.id">
              {{ p.display_name || p.name }}
            </option>
          </select>
        </label>
        <label class="field">
          {{ t('全屏预设', 'Fullscreen preset') }}
          <select v-model="data.fullscreen_profile">
            <option value="">{{ t('不指定', 'None') }}</option>
            <option
              v-for="p in data.presets.filter((p) => Math.max(p.width, p.height) >= data!.fullscreen_min_max_size)"
              :key="p.id"
              :value="p.id"
            >
              {{ p.display_name || p.name }}
            </option>
          </select>
        </label>
        <label class="field">
          {{ t('最大分辨率', 'Maximum resolution') }}
          <select v-model.number="data.max_size_limit">
            <option v-for="size in data.resolution_cap_options" :key="size.value" :value="size.value">
              {{ size.label }}
            </option>
          </select>
        </label>
        <label class="field">
          {{ t('网络带宽预设', 'Bandwidth profile') }}
          <select v-model="data.bandwidth_preset" name="bandwidth">
            <option value="">{{ t('自定义', 'Custom') }}</option>
            <option v-for="rate in data.bandwidth_presets" :key="rate.key" :value="rate.key">
              {{ t(rate.label) }}
            </option>
          </select>
        </label>
      </div>
      <div class="actions">
        <small class="muted" v-if="data.bandwidth_preset === 'auto'">
          {{ original?.bandwidth_preset === 'auto' ? t('已启用自动预算', 'Auto budget enabled') : t('保存后启用自动预算', 'Save to enable the auto budget') }}
          · {{ t('每台设备的观看者共享上行带宽', 'Viewers share the device uplink') }}
        </small>
        <small class="muted" v-else>
          {{ original?.bandwidth_preset === 'auto' ? t('保存后关闭自动预算', 'Save to disable the auto budget') : t('自动预算未启用', 'Auto budget disabled') }}
        </small>
        <button type="button" name="budget" class="btn" @click="tab = 'runtime'; runtime?.showBudget()">
          {{ t('调整上行预算', 'Adjust uplink budget') }}
        </button>
      </div>
      <fieldset class="stack m-0 border-0 p-0" :disabled="busy">
        <legend>{{ t('允许的画质预设', 'Available presets') }}</legend>
        <label v-for="p in data.presets" :key="p.id" class="toolbar">
          <input type="checkbox" v-model="data.enabled_presets" :value="p.id" />
          {{ p.display_name || p.name }}
        </label>
      </fieldset>
      <fieldset class="stack m-0 border-0 p-0" :disabled="busy">
        <legend>{{ t('投屏传输方式', 'Streaming transports') }}</legend>
        <label v-for="mode in enabledModes" :key="mode" class="toolbar">
          <input type="checkbox" v-model="data.enabled_stream_modes" :value="mode" />
          {{ mode }}
        </label>
      </fieldset>
      </template>
      <div class="actions">
        <button class="btn primary" type="submit" :disabled="busy || !changed">
          <Save />
          {{ t('保存设置', 'Save settings') }}
        </button>
      </div>
    </form>
    <section v-show="tab === 'quality'" class="card stack presets">
      <header class="page-head">
        <div>
          <h2>{{ t('画质预设', 'Video presets') }}</h2>
          <p class="muted">
            {{
              t(
                '内置预设可恢复默认值，自定义预设可编辑和删除。',
                'Built-ins can be reset. Custom presets can be edited or deleted.',
              )
            }}
          </p>
        </div>
        <button class="btn primary" :disabled="busy" @click="openPreset()">
          <Plus />
          {{ t('新增预设', 'Add preset') }}
        </button>
      </header>
      <div v-for="p in data.presets" :key="p.id" class="preset" :class="{ active: p.id === data.default_preset_id }">
        <strong>{{ p.display_name || p.name }}</strong>
        <small class="muted">{{ p.width }} × {{ p.height }} · {{ p.max_fps }} fps · {{ p.bitrate_mbps }} Mbps</small>
        <div class="actions">
          <button v-if="!data.enabled_presets.includes(p.id)" class="btn" :disabled="busy" @click="data.enabled_presets.push(p.id)">
            {{ t('未启用 · 勾选启用', 'Disabled · Select to enable') }}
          </button>
          <span v-if="!p.enabled && data.enabled_presets.includes(p.id)" class="muted">{{ t('保存设置后启用', 'Save settings to enable') }}</span>
          <button class="btn" :disabled="busy || p.fullscreen_only || !data.enabled_presets.includes(p.id) || p.id === data.default_preset_id" @click="data.default_preset_id = p.id">
            {{ p.id === data.default_preset_id ? t('已选择','Selected') : t('设为默认','Set default') }}
          </button>
          <button v-if="p.builtin" class="btn" :disabled="busy" @click="resetPreset(p)"><RotateCcw />{{ t('重置','Reset') }}</button>
          <template v-else>
            <button class="btn" :disabled="busy" @click="openPreset(p)">{{ t('编辑', 'Edit') }}</button>
            <button class="btn danger" :disabled="busy" @click="removePreset(p)"><Trash2 />{{ t('删除', 'Delete') }}</button>
          </template>
        </div>
      </div>
    </section>
    </div>
    <Runtime ref="runtime" v-show="tab === 'runtime'" area="quality" />
    <Dialog
      v-if="data && (edit || creating)"
      :title="creating ? t('新增画质预设', 'Create preset') : t('编辑画质预设', 'Edit preset')"
      :locked="busy"
      @close="closePreset"
    >
      <form id="preset-form" :inert="busy" class="stack" @submit.prevent="savePreset" @input="presetError = ''">
        <p class="muted">{{ t(
          `长边范围为 ${data.min_preset_max_size} 至 ${data.max_preset_max_size} 像素，全屏专用至少 ${data.fullscreen_min_max_size} 像素。`,
          `Use a long edge of ${data.min_preset_max_size}–${data.max_preset_max_size} pixels, or at least ${data.fullscreen_min_max_size} for fullscreen only.`,
        ) }}</p>
        <label class="field">
          {{ t('名称', 'Name') }}
          <input v-model.trim="form.name" maxlength="32" required />
        </label>
        <div class="form-grid">
          <label class="field">
            {{ t('宽度', 'Width') }}
            <input v-model.number="form.width" type="number" min="320" :max="data.max_preset_max_size" required />
          </label>
          <label class="field">
            {{ t('高度', 'Height') }}
            <input v-model.number="form.height" type="number" min="240" :max="data.max_preset_max_size" required />
          </label>
          <label class="field">
            FPS
            <input v-model.number="form.max_fps" type="number" min="15" max="240" required />
          </label>
          <label class="field">
            {{ t('码率 Mbps', 'Bitrate Mbps') }}
            <input v-model.number="form.bitrate_mbps" type="number" min="0.1" max="10" step="any" required />
          </label>
        </div>
        <label class="toolbar">
          <input v-model="form.fullscreen_only" type="checkbox" />
          {{ t('仅用于全屏', 'Fullscreen only') }}
        </label>
      </form>
      <template #footer>
        <p v-if="presetError" class="error" role="alert">{{ presetError }}</p>
        <button type="button" class="btn" :disabled="busy" @click="closePreset">{{ t('取消', 'Cancel') }}</button>
        <button class="btn primary" type="submit" form="preset-form" :disabled="busy">
          {{ busy ? t('保存中…', 'Saving…') : t('保存预设', 'Save preset') }}
        </button>
      </template>
    </Dialog>
  </div>
</template>
<style scoped>
.catalog { display: grid; grid-template-columns: minmax(275px, 29%) minmax(0, 1fr); gap: 16px; align-items: start; }
.catalog.policy { grid-template-columns: 1fr; }
.policy .field { grid-template-columns: 1fr minmax(80px, 25%); }
.presets { grid-row: 1; gap: 9px; padding: 14px; }
.preset { display: grid; gap: 6px; background: var(--bg); padding: 10px; border: 1px solid transparent; border-radius: 11px; }
.preset.active { border-color: var(--blue); background: var(--soft); }
.preset .actions { gap: 5px; }
.preset .btn { min-height: 30px; padding: 4px 7px; }
.catalog .field { display: grid; grid-template-columns: 1fr 55%; align-items: center; border-top: 1px solid var(--border); padding-top: 12px; }
.catalog .form-grid { grid-template-columns: 1fr; }
.catalog fieldset { display: flex; flex-direction: row; flex-wrap: wrap; padding-block: 10px; }
legend { font-weight: var(--ui-weight); }
@media (max-width: 760px) {
  .catalog { grid-template-columns: minmax(0, 1fr); }
  .presets { grid-row: auto; }
  .preset .btn { min-height: 40px; }
}
</style>

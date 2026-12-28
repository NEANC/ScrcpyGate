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
interface Catalog {
  presets: Preset[];
  default_preset_id: string;
  fullscreen_profile: string;
  enabled_presets: string[];
  enabled_stream_modes: string[];
  stream_modes: string[];
  max_size_limit: number;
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
const data = ref<Catalog>();
const status = ref<Status>();
const statusError = ref('');
const statusBusy = ref(false);
const original = ref('');
const busy = ref(false);
const failure = ref('');
const edit = ref<Preset>();
const creating = ref(false);
const form = ref({ name: '', width: 1280, height: 720, max_fps: 30, bitrate_mbps: 3, fullscreen_only: false });
const changed = computed(() => !!data.value && JSON.stringify(settings()) !== original.value);
const editable = computed(() => data.value?.presets.filter((p) => !p.builtin) ?? []);
const enabledModes = computed(() => data.value?.stream_modes ?? []);

// Build the exact supported catalog payload and compare it with the loaded baseline.
function settings() {
  const d = data.value!;
  return {
    default_preset_id: d.default_preset_id,
    fullscreen_profile: d.fullscreen_profile,
    enabled_presets: d.enabled_presets,
    enabled_stream_modes: d.enabled_stream_modes,
    max_size_limit: d.max_size_limit,
    bandwidth_preset: d.bandwidth_preset,
  };
}

// Read the authoritative catalog before presenting editable controls.
async function load() {
  failure.value = '';
  busy.value = true;
  try {
    data.value = await request<Catalog>('/api/admin/video/presets');
    original.value = JSON.stringify(settings());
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
    data.value = await request<Catalog>('/api/admin/video/presets', { method: 'PUT', body: settings() });
    original.value = JSON.stringify(settings());
    toast(t('画质设置已保存', 'Video settings saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Open a custom profile with values copied from the selected catalog entry.
function openPreset(preset?: Preset) {
  edit.value = preset;
  creating.value = !preset;
  form.value = preset
    ? {
        name: preset.name,
        width: preset.width,
        height: preset.height,
        max_fps: preset.max_fps,
        bitrate_mbps: preset.bitrate_mbps,
        fullscreen_only: preset.fullscreen_only,
      }
    : { name: '', width: 1280, height: 720, max_fps: 30, bitrate_mbps: 3, fullscreen_only: false };
}

// Create or update one validated preset without changing unrelated catalog fields.
async function savePreset() {
  if (busy.value) return;
  const id = edit.value?.id;
  const url = id ? '/api/admin/video/presets/' + encodeURIComponent(id) : '/api/admin/video/presets';
  busy.value = true;
  failure.value = '';
  try {
    await request(url, { method: id ? 'PUT' : 'POST', body: form.value });
    edit.value = undefined;
    await load();
    toast(t('预设已保存', 'Preset saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Confirm destructive catalog operations before sending them to the server.
async function removePreset(preset: Preset) {
  if (!confirm(t('删除预设「' + preset.name + '」？', 'Delete preset “' + preset.name + '”?'))) return;
  busy.value = true;
  try {
    await request('/api/admin/video/presets/' + encodeURIComponent(preset.id), { method: 'DELETE' });
    await load();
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
    data.value = await request<Catalog>('/api/admin/video/presets/' + encodeURIComponent(preset.id) + '/reset', {
      method: 'POST',
    });
    original.value = JSON.stringify(settings());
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
    <section class="card stack">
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
    <form v-if="data" class="card stack" @submit.prevent="save">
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
              v-for="p in data.presets.filter((p) => Math.max(p.width, p.height) >= 1280)"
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
      <div class="actions">
        <button class="btn primary" type="submit" :disabled="busy || !changed">
          <Save />
          {{ t('保存目录设置', 'Save catalog settings') }}
        </button>
      </div>
    </form>
    <section v-if="data" class="card stack">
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
        <button class="btn primary" @click="openPreset()">
          <Plus />
          {{ t('新增预设', 'Add preset') }}
        </button>
      </header>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>{{ t('名称', 'Name') }}</th>
              <th>{{ t('分辨率', 'Resolution') }}</th>
              <th>FPS</th>
              <th>{{ t('码率', 'Bitrate') }}</th>
              <th>{{ t('类型', 'Type') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in data.presets" :key="p.id">
              <td>{{ p.display_name || p.name }}</td>
              <td>{{ p.width }} × {{ p.height }}</td>
              <td>{{ p.max_fps }}</td>
              <td>{{ p.bitrate_mbps }} Mbps</td>
              <td>
                {{ p.builtin ? t('内置', 'Built in') : t('自定义', 'Custom') }} ·
                {{ p.enabled ? t('启用', 'Enabled') : t('停用', 'Disabled') }}
              </td>
              <td>
                <div class="actions">
                  <button v-if="p.builtin" class="btn" :disabled="busy" @click="resetPreset(p)">
                    <RotateCcw />
                    {{ t('恢复默认', 'Reset') }}
                  </button>
                  <template v-else>
                    <button class="btn" :disabled="busy" @click="openPreset(p)">
                      {{ t('编辑', 'Edit') }}
                    </button>
                    <button class="btn danger" :disabled="busy" @click="removePreset(p)">
                      <Trash2 />
                      {{ t('删除', 'Delete') }}
                    </button>
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
    <Runtime area="quality" />
    <Dialog
      v-if="edit || creating"
      :title="creating ? t('新增画质预设', 'Create preset') : t('编辑画质预设', 'Edit preset')"
      @close="edit = undefined"
    >
      <form class="stack" @submit.prevent="savePreset">
        <label class="field">
          {{ t('名称', 'Name') }}
          <input v-model.trim="form.name" maxlength="32" required />
        </label>
        <div class="form-grid">
          <label class="field">
            宽度
            <input v-model.number="form.width" type="number" min="320" max="3840" required />
          </label>
          <label class="field">
            高度
            <input v-model.number="form.height" type="number" min="240" max="2160" required />
          </label>
          <label class="field">
            FPS
            <input v-model.number="form.max_fps" type="number" min="15" max="240" required />
          </label>
          <label class="field">
            {{ t('码率 Mbps', 'Bitrate Mbps') }}
            <input v-model.number="form.bitrate_mbps" type="number" min="0.1" max="10" step="0.1" required />
          </label>
        </div>
        <label class="toolbar">
          <input v-model="form.fullscreen_only" type="checkbox" />
          {{ t('仅用于全屏', 'Fullscreen only') }}
        </label>
      </form>
      <template #footer>
        <button type="button" class="btn" @click="edit = undefined">{{ t('取消', 'Cancel') }}</button>
        <button class="btn primary" type="button" @click="savePreset">
          {{ t('保存预设', 'Save preset') }}
        </button>
      </template>
    </Dialog>
  </div>
</template>

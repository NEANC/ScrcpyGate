<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Bot, Pencil, Play, RefreshCw, Square } from '@lucide/vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';
import { alasStatus } from './model';
import Dialog from '../components/Dialog.vue';
import AlasEditor from '../resources/AlasEditor.vue';

interface Assignment {
  config_name: string;
  can_run: boolean;
  can_edit: boolean;
  is_default: boolean;
}
interface State {
  status?: string;
  task?: string;
  detail?: string;
  can_run?: boolean;
  can_edit?: boolean;
}
interface ConfigsResponse {
  configs?: Assignment[];
  default_config?: string;
}
const props = withDefaults(defineProps<{ deviceId: string; config?: string; inline?: boolean; enabled?: boolean }>(), {
  inline: false,
  enabled: true,
});
const configs = ref<Assignment[]>([]),
  selected = ref(''),
  status = ref<State>({}),
  loading = ref(false),
  busy = ref(false),
  error = ref(''),
  editing = ref(false);
let revision = 0;
const selectedAssignment = computed(() => configs.value.find((item) => item.config_name === selected.value));
const canRun = computed(() => status.value.can_run ?? selectedAssignment.value?.can_run ?? false);
const canEdit = computed(() => status.value.can_edit ?? selectedAssignment.value?.can_edit ?? false);

/** Reads only the selected configuration status after validating an assigned config list when needed. */
async function load() {
  const stamp = ++revision;
  status.value = {};
  error.value = '';
  configs.value = [];
  selected.value = '';
  if (!props.enabled || props.inline) return;
  loading.value = true;
  try {
    let name = props.config ?? '';
    if (!name) {
      const data = await request<ConfigsResponse>('/api/alas/configs', { query: { device_id: props.deviceId } });
      if (stamp !== revision) return;
      configs.value = data.configs ?? [];
      name =
        configs.value.find((item) => item.config_name === data.default_config)?.config_name ??
        configs.value[0]?.config_name ??
        '';
    }
    if (!name) return;
    selected.value = name;
    await readStatus(stamp, props.deviceId, name);
  } catch (cause) {
    if (stamp === revision) error.value = errorText(cause);
  } finally {
    if (stamp === revision) loading.value = false;
  }
}

/** Reads one status and discards responses belonging to an older device or config. */
async function readStatus(stamp: number, deviceId: string, name: string) {
  try {
    const value = await request<State>('/api/alas/status', { query: { device_id: deviceId, config: name } });
    if (stamp === revision && deviceId === props.deviceId && name === selected.value) status.value = value;
  } catch (cause) {
    if (stamp === revision) error.value = errorText(cause);
  }
}

/** Switches status to one listed assignment and invalidates any older response. */
function selectConfig(name: string) {
  selected.value = name;
  status.value = {};
  error.value = '';
  if (name) void readStatus(++revision, props.deviceId, name);
}

/** Runs a permission-checked ALAS action using the server's explicit request shape. */
async function run(action: 'start' | 'stop') {
  if (busy.value || !selected.value || !canRun.value) return;
  if (action === 'start' && !['idle', 'stopped', 'error'].includes(status.value.status ?? '')) return;
  if (action === 'stop' && status.value.status !== 'running') return;
  if (action === 'stop' && !window.confirm(t('停止当前 ALAS 任务？', 'Stop the current ALAS task?'))) return;
  busy.value = true;
  error.value = '';
  const stamp = ++revision,
    deviceId = props.deviceId,
    name = selected.value;
  try {
    const result = await request<{ ok?: boolean; error?: string }>('/api/alas/toggle', {
      method: 'POST',
      body: { config_name: name, device_id: deviceId, action },
    });
    if (result.ok === false) throw new Error(result.error || t('操作失败', 'Operation failed'));
    toast(t('ALAS 操作已提交', 'ALAS operation submitted'), 'success');
    if (stamp === revision) await readStatus(stamp, deviceId, name);
  } catch (cause) {
    if (stamp === revision) error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

watch(
  () => [props.deviceId, props.config, props.inline, props.enabled],
  () => void load(),
  { immediate: true },
);
</script>
<template>
  <AlasEditor v-if="props.enabled && props.inline && props.config" :config="props.config" :device-id="props.deviceId" inline />
  <section v-else-if="props.enabled && !props.inline" class="alas-card">
    <header>
      <span class="icon"><Bot /></span>
      <span class="heading">
        <strong>{{ t('ALAS 运行管理', 'ALAS runtime') }}</strong>
        <small>{{ props.deviceId }}</small>
      </span>
      <button class="btn" :disabled="loading" @click="load">
        <RefreshCw />
        {{ t('刷新', 'Refresh') }}
      </button>
    </header>
    <p v-if="loading" class="muted">{{ t('正在读取 ALAS 状态…', 'Loading ALAS status…') }}</p>
    <p v-else-if="error" class="error" role="alert">{{ error }}</p>
    <template v-else-if="selected">
      <div class="toolbar">
        <label v-if="configs.length" class="field">
          {{ t('配置', 'Configuration') }}
          <select :value="selected" @change="selectConfig(($event.target as HTMLSelectElement).value)">
            <option v-for="item in configs" :key="item.config_name" :value="item.config_name">
              {{ item.config_name }}
            </option>
          </select>
        </label>
        <span class="config-name" v-else>{{ selected }}</span>
        <span class="status" :data-state="status.status">
          {{ alasStatus(status.status) }}
          <small v-if="status.task">· {{ status.task }}</small>
        </span>
      </div>
      <p v-if="status.detail" class="muted">{{ status.detail }}</p>
      <div class="actions">
        <button
          class="btn primary"
          :disabled="busy || !canRun || !['idle', 'stopped', 'error'].includes(status.status ?? '')"
          @click="run('start')"
        >
          <Play />
          {{ t('启动', 'Start') }}
        </button>
        <button class="btn" :disabled="busy || !canRun || status.status !== 'running'" @click="run('stop')">
          <Square />
          {{ t('停止', 'Stop') }}
        </button>
        <button v-if="canEdit" class="btn" @click="editing = true">
          <Pencil />
          {{ t('编辑配置', 'Edit configuration') }}
        </button>
      </div>
    </template>
    <p v-else class="muted">{{ t('此设备没有可访问的 ALAS 配置', 'No accessible ALAS configuration') }}</p>
    <Dialog v-if="editing && selected && canEdit" :title="selected" wide @close="editing = false">
      <AlasEditor :config="selected" :device-id="props.deviceId" />
    </Dialog>
  </section>
  <p v-else class="muted">{{ t('ALAS 当前未启用', 'ALAS is not enabled') }}</p>
</template>
<style scoped>
.alas-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  overflow-wrap: anywhere;
}
.alas-card header,
.heading,
.toolbar,
.actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.alas-card header,
.toolbar {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--hover);
}
.icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 11px;
  border: 1px solid var(--border);
  background: var(--panel);
  color: var(--muted);
}
.heading {
  flex: 1;
  min-width: 0;
  align-items: flex-start;
  flex-direction: column;
  gap: 2px;
}
.heading small {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.heading small,
.muted {
  color: var(--muted);
  font-size: var(--ui-meta);
}
.toolbar {
  flex-wrap: wrap;
  justify-content: space-between;
}
.field {
  flex: 1 1 170px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  font-size: var(--ui-meta);
  color: var(--muted);
}
select {
  min-width: 0;
  width: 100%;
  min-height: 36px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel);
  padding: 6px;
  color: inherit;
}
.status {
  border-radius: 20px;
  background: var(--panel);
  padding: 3px 8px;
  font-size: var(--ui-meta);
}
.status[data-state='running'] {
  color: var(--success, #087a55);
  background: rgb(52 199 89 / 14%);
}
.status[data-state='error'] {
  color: var(--danger);
  background: rgb(255 59 48 / 12%);
}
.actions {
  flex-wrap: wrap;
  gap: 8px;
}
.btn {
  min-height: 38px;
  gap: 6px;
  border-radius: 99px;
  padding: 0 14px;
}
.btn svg {
  width: 14px;
  height: 14px;
}
</style>

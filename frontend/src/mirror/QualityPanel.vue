<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';

interface Preset {
  id: string;
  name: string;
  max_size: number;
  max_fps: number;
  video_bit_rate: number;
  projection_allowed?: boolean;
}
interface Quality {
  preset_catalog?: Preset[];
  enabled_presets?: string[];
  selected_preset_id?: string;
  stream_mode?: string;
  enabled_stream_modes?: string[];
}
interface ApplyResult {
  ok?: boolean;
  error?: string;
}
const props = defineProps<{ deviceId?: string; clientId?: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const presets = ref<Preset[]>([]),
  selected = ref(''),
  mode = ref('raw'),
  modes = ref<string[]>(['raw']),
  loading = ref(true),
  busy = ref(false),
  error = ref('');

/** Loads the projection-safe presets available to the current account. */
async function load() {
  loading.value = true;
  error.value = '';
  try {
    const data = await request<Quality>('/api/video/preferences');
    const enabled = new Set(data.enabled_presets ?? []);
    presets.value = (data.preset_catalog ?? []).filter(
      (preset) => preset.projection_allowed === true && enabled.has(preset.id),
    );
    selected.value = data.selected_preset_id ?? presets.value[0]?.id ?? '';
    modes.value = data.enabled_stream_modes ?? ['raw'];
    mode.value = data.stream_mode ?? modes.value[0] ?? 'raw';
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    loading.value = false;
  }
}

/** Saves defaults while idle, or applies the selected preset to this active viewer. */
async function save() {
  if (busy.value || !selected.value) return;
  busy.value = true;
  error.value = '';
  const active = Boolean(props.deviceId);
  const path = active
    ? `/api/devices/${encodeURIComponent(props.deviceId!)}/mirror/settings`
    : '/api/video/preferences';
  const body = active
    ? { profile: selected.value, scrcpy_stream_mode: mode.value, client_id: props.clientId ?? '' }
    : { profile: selected.value, stream_mode: mode.value };
  try {
    const result = await request<ApplyResult>(path, { method: 'PUT', body });
    if (result.ok === false) throw new Error(result.error || t('画质应用失败', 'Could not apply video quality'));
    toast(
      t(
        active ? '画质已应用到当前投屏' : '画质偏好已保存',
        active ? 'Video quality applied to this stream' : 'Video preference saved',
      ),
      'success',
    );
    emit('saved');
    emit('close');
  } catch (cause) {
    error.value = errorText(cause);
  } finally {
    busy.value = false;
  }
}

onMounted(() => void load());
</script>
<template>
  <Dialog :title="t('画面与画质', 'Display and video quality')" wide @close="emit('close')">
    <div class="quality">
      <p v-if="loading" class="muted">{{ t('正在读取画质选项…', 'Loading video options…') }}</p>
      <p v-else-if="error" class="error" role="alert">
        {{ error }}
        <button class="btn" @click="load">{{ t('重试', 'Retry') }}</button>
      </p>
      <template v-else>
        <p class="muted">
          {{
            props.deviceId
              ? t('修改会立即应用到当前投屏。', 'Changes apply to the active stream.')
              : t('保存为下次投屏使用的账户偏好。', 'Save this as the account preference for the next stream.')
          }}
        </p>
        <fieldset :disabled="busy" class="presets">
          <legend>{{ t('视频预设', 'Video preset') }}</legend>
          <label v-for="preset in presets" :key="preset.id" class="preset" :class="{ chosen: selected === preset.id }">
            <input v-model="selected" type="radio" name="quality" :value="preset.id" />
            <span>
              <strong>{{ preset.name }}</strong>
              <small>
                {{ preset.max_size }} px · {{ preset.max_fps }} fps ·
                {{ (preset.video_bit_rate / 1000000).toFixed(1) }} Mbps
              </small>
            </span>
          </label>
        </fieldset>
        <label class="field">
          {{ t('传输模式', 'Stream mode') }}
          <select v-model="mode">
            <option v-for="item in modes" :key="item" :value="item">{{ item.toUpperCase() }}</option>
          </select>
        </label>
      </template>
      <div class="actions">
        <button class="btn" :disabled="busy" @click="emit('close')">{{ t('取消', 'Cancel') }}</button>
        <button class="btn primary" :disabled="busy || loading || Boolean(error) || !presets.length" @click="save">
          {{ busy ? t('正在保存…', 'Saving…') : t('保存并应用', 'Save and apply') }}
        </button>
      </div>
    </div>
  </Dialog>
</template>
<style scoped>
.quality {
  display: grid;
  gap: 14px;
}
.muted {
  margin: 0;
  color: var(--muted);
}
.error {
  color: var(--danger);
}
.presets {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 9px;
  border: 0;
  padding: 0;
  margin: 0;
}
.presets legend {
  grid-column: 1/-1;
  font-weight: 650;
  margin-bottom: 6px;
}
.preset {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
  cursor: pointer;
}
.preset.chosen {
  border-color: var(--primary);
  background: var(--soft);
}
.preset span {
  display: grid;
  gap: 3px;
}
.preset small {
  color: var(--muted);
}
.field {
  display: grid;
  gap: 6px;
  font-weight: 600;
}
.field select {
  max-width: 180px;
  min-height: 38px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  padding: 7px;
  color: inherit;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 5px;
}
.btn {
  min-height: 38px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  padding: 7px 12px;
  color: inherit;
}
.primary {
  background: var(--primary);
  border-color: var(--primary);
  color: white;
}
.btn:disabled {
  opacity: 0.5;
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ExternalLink, RefreshCw, Save } from '@lucide/vue';
import { ApiError, request } from '../api';
import { errorText, t } from '../app';

interface Task {
  id: string;
  label: string;
}
interface Option {
  label: string;
  value: unknown;
  selected?: boolean;
}
interface Field {
  name: string;
  title: string;
  type: string;
  value: unknown;
  options?: Option[];
  disabled?: boolean;
}
interface Page {
  config: string;
  task: string;
  tasks: Task[];
  fields: Field[];
  status: string;
  revision: string;
  can_edit: boolean;
}

const props = defineProps<{ config: string; deviceId?: string; inline?: boolean }>();
const page = ref<Page>();
const task = ref('');
const notice = ref('');
const failure = ref('');
const draft = ref<{ name: string; value: unknown }>();
const loading = ref(false);
const saving = ref(false);
let sequence = 0;
const query = computed(() => ({ config: props.config, ...(props.deviceId ? { device_id: props.deviceId } : {}) }));

const standalone = computed(() => {
  const params = new URLSearchParams({ alas: props.config });
  if (props.deviceId) params.set('device', props.deviceId);
  return '/mirror?' + params;
});

function refresh() {
  if (draft.value && !confirm(t('刷新将丢弃未保存的修改，继续吗？', 'Discard unsaved changes and refresh?'))) return;
  void load();
}

// Ignore responses from an older config or device selection.
async function load(change?: { revision: string; changes: Record<string, unknown> }) {
  if (!props.config || saving.value) return;
  const stamp = ++sequence;
  loading.value = true;
  saving.value = !!change;
  failure.value = '';
  notice.value = change ? t('保存中…', 'Saving…') : t('加载中…', 'Loading…');
  try {
    const response = await request<Page>('/api/alas/config-fields', {
      method: change ? 'PUT' : 'GET',
      query: { ...query.value, ...(task.value ? { task: task.value } : {}) },
      body: change,
      timeout: 22000,
    });
    if (stamp !== sequence) return;
    page.value = response;
    task.value = response.task;
    draft.value = undefined;
    notice.value = !response.can_edit
      ? t('只读', 'Read only')
      : response.status === 'running'
        ? t('运行中，停止后可编辑', 'Running. Stop it to edit.')
        : t(change ? '已保存并回读' : '每次保存一项', change ? 'Saved and reloaded' : 'Save one field at a time');
  } catch (error) {
    if (stamp !== sequence) return;
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      page.value = undefined;
      failure.value = t('没有访问权限', 'Access denied');
    } else {
      failure.value = errorText(error);
    }
    notice.value = '';
  } finally {
    if (stamp === sequence) {
      loading.value = false;
      saving.value = false;
    }
  }
}

// Keep one dirty field at a time so a revision refresh cannot discard another edit.
function updateField(field: Field, event: Event) {
  const target = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  let value: unknown = target.value;
  if (field.type === 'checkbox') value = (target as HTMLInputElement).checked;
  if (field.type === 'select') value = field.options?.[Number(target.value)]?.value;
  // Keep the rendered value in sync with the unsaved change across reactive updates.
  field.value = value;
  draft.value = { name: field.name, value };
}

// Submit one field with the revision that produced its current controls.
function saveField() {
  if (!draft.value || !page.value) return;
  void load({ revision: page.value.revision, changes: { [draft.value.name]: draft.value.value } });
}

// Switching either scope invalidates the active response before loading the new instance.
watch(
  () => [props.config, props.deviceId],
  () => {
    sequence++;
    page.value = undefined;
    task.value = '';
    draft.value = undefined;
    failure.value = '';
    saving.value = false;
    void load();
  },
  { immediate: true },
);

// Prevent in-flight responses from updating an unmounted editor.
onBeforeUnmount(() => {
  sequence++;
});
</script>

<template>
  <section class="alas-editor" :class="{ inline }" :aria-busy="loading || saving">
    <div class="editor-toolbar">
      <label class="sr-only" :for="`alas-task-${config}`">{{ t('选择任务', 'Select task') }}</label>
      <select
        :id="`alas-task-${config}`"
        v-model="task"
        :disabled="loading || saving || !page?.tasks.length"
        @change="load()"
      >
        <option v-for="item in page?.tasks ?? []" :key="item.id" :value="item.id">{{ item.label }}</option>
      </select>
      <Teleport to="#alas-actions" :disabled="!inline">
        <button :class="{ btn: !inline }" type="button" :disabled="loading || saving" @click="refresh"
          :aria-label="t('刷新 ALAS', 'Refresh ALAS')" :title="t('刷新 ALAS', 'Refresh ALAS')">
          <RefreshCw :class="{ spin: loading }" />
          <span v-if="!inline">{{ t('刷新', 'Refresh') }}</span>
        </button>
        <a v-if="inline" :href="standalone" target="_blank" rel="noopener noreferrer"
          :aria-label="t('在新窗口打开 ALAS', 'Open ALAS in new window')"
          :title="t('在新窗口打开 ALAS', 'Open ALAS in new window')"><ExternalLink /></a>
      </Teleport>
      <span role="status">{{ failure || notice }}</span>
    </div>
    <p v-if="!page && !failure" class="muted">{{ t('正在加载 ALAS 字段…', 'Loading ALAS fields…') }}</p>
    <p v-else-if="failure" class="error" role="alert">{{ failure }}</p>
    <fieldset v-else :disabled="!page?.can_edit || page?.status === 'running' || loading || saving">
      <div v-for="field in page?.fields ?? []" :key="field.name" class="field-row">
        <label :for="`alas-field-${field.name}`" :title="field.name">{{ field.title || field.name }}</label>
        <select
          v-if="field.type === 'select'"
          :id="`alas-field-${field.name}`"
          :value="field.options?.findIndex((option) => Object.is(option.value, field.value))"
          :disabled="field.disabled || (!!draft && draft.name !== field.name)"
          @change="updateField(field, $event)"
        >
          <option v-for="(option, index) in field.options ?? []" :key="index" :value="index">
            {{ option.label }}
          </option>
        </select>
        <textarea
          v-else-if="field.type === 'textarea'"
          :id="`alas-field-${field.name}`"
          :value="String(field.value ?? '')"
          :disabled="field.disabled || (!!draft && draft.name !== field.name)"
          @input="updateField(field, $event)"
        />
        <input
          v-else
          :id="`alas-field-${field.name}`"
          :type="field.type === 'checkbox' ? 'checkbox' : 'text'"
          :checked="field.type === 'checkbox' ? !!field.value : undefined"
          :value="field.type === 'checkbox' ? undefined : String(field.value ?? '')"
          :disabled="field.disabled || (!!draft && draft.name !== field.name)"
          @input="updateField(field, $event)"
        />
        <button
          v-if="draft?.name === field.name"
          class="btn save-field"
          type="button"
          :disabled="loading || saving"
          @click="saveField"
        >
          <Save />
          {{ t('保存', 'Save') }}
        </button>
      </div>
    </fieldset>
  </section>
</template>

<style scoped>
.alas-editor {
  container-type: inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  min-height: 0;
  overflow: auto;
  gap: 12px;
  min-width: 0;
}
.alas-editor.inline { zoom: var(--alas-scale, 1); }
.editor-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--hover);
}
.btn {
  border-radius: 99px;
  min-height: 38px;
}
.editor-toolbar > span {
  color: var(--muted);
  font-size: var(--ui-meta);
  overflow-wrap: anywhere;
}
.editor-toolbar select,
.field-row input:not([type='checkbox']),
.field-row select,
.field-row textarea {
  min-width: 0;
  min-height: 38px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
}
.editor-toolbar select {
  flex: 0 1 240px;
}
.field-row {
  display: grid;
  grid-template-columns: minmax(120px, 1fr) minmax(140px, 2fr) auto;
  align-items: center;
  gap: 10px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border);
}
.field-row label {
  overflow-wrap: anywhere;
}
.field-row textarea {
  resize: vertical;
  min-height: 72px;
}
.field-row input[type='checkbox'] {
  width: 18px;
  height: 18px;
}
.muted {
  color: var(--muted);
}
.error {
  color: var(--danger, var(--text));
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
fieldset {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
@container (max-width: 560px) {
  .field-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }
  .field-row button {
    justify-self: start;
  }
}
</style>

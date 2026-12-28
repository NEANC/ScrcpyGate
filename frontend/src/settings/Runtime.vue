<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RefreshCw, RotateCcw, Save } from '@lucide/vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';

type Value = string | number | boolean;
interface Field {
  name: string;
  area: string;
  group: string;
  kind: 'str' | 'int' | 'float' | 'bool';
  zh: string;
  en: string;
  default: Value;
  rule?: Value[] | number | null;
  source: string;
  advanced?: boolean;
  global?: boolean;
  global_enabled?: boolean;
}
interface RuntimeData {
  area: string;
  revision: string;
  values: Record<string, Value>;
  fields: Field[];
  diagnostics?: string[][];
  devices?: { id: string; name: string }[];
  ceiling?: number;
  rtc_helpers_available?: boolean;
  ws_only?: boolean;
  rtc_udp_port?: number;
}
const props = withDefaults(
  defineProps<{
    area: 'quality' | 'site' | 'logs' | 'security';
    deviceId?: string;
    group?: string;
    compact?: boolean;
  }>(),
  { compact: false },
);
const emit = defineEmits<{ saved: [area: string] }>();
const data = ref<RuntimeData>();
const draft = ref<Record<string, Value>>({});
const original = ref<Record<string, Value>>({});
const overrides = ref(new Set<string>());
const dirty = computed(
  () =>
    new Set([
      ...Object.keys(original.value).filter((name) => !overrides.value.has(name)),
      ...[...overrides.value].filter(
        (name) => !Object.hasOwn(original.value, name) || original.value[name] !== draft.value[name],
      ),
    ]),
);
const busy = ref(false);
const failure = ref('');
const device = ref(props.deviceId ?? '');
const search = ref('');
let loadRevision = 0;
const groups = computed(() => [...new Set((data.value?.fields ?? []).map((f) => f.group))]);
const selectedGroup = ref(props.group ?? new URLSearchParams(location.search).get('group') ?? '');
const visibleFields = computed(
  () =>
    data.value?.fields.filter(
      (f) =>
        (search.value || !selectedGroup.value || f.group === selectedGroup.value) &&
        (!search.value ||
          [f.name, f.zh, f.en, f.group].some((v) => v.toLowerCase().includes(search.value.toLowerCase()))),
    ) ?? [],
);
const header = computed(
  () =>
    ({
      quality: t('画质与传输', 'Video & transport'),
      site: t('登录页', 'Login page'),
      logs: t('日志与记录', 'Logs & history'),
      security: t('登录与会话', 'Login & sessions'),
    })[props.area],
);
const secureContext = window.isSecureContext;
const groupName = (key: string) =>
  ({
    encoder: t('视频编码', 'Video encoder'),
    transport: t('传输与连接', 'Transport'),
    adb: t('ADB 与设备探测', 'ADB & discovery'),
    login: t('登录页', 'Login page'),
    logs: t('日志与记录', 'Logs & history'),
    sessions: t('会话策略', 'Session policy'),
  })[key] ?? key;

// Load only the runtime settings owned by the current page and optional device.
async function load() {
  const revision = ++loadRevision;
  busy.value = true;
  failure.value = '';
  try {
    const result = await request<RuntimeData>('/api/admin/video/runtime', {
      query: {
        area: props.area,
        device_id: device.value || undefined,
      },
    });
    if (revision !== loadRevision) return;
    if (result.area !== props.area)
      throw new Error(t('设置版本不匹配，请刷新页面', 'Settings version mismatch. Reload this page.'));
    data.value = result;
    draft.value = {};
    for (const field of result.fields) draft.value[field.name] = result.values[field.name] ?? field.default;
    original.value = { ...result.values };
    overrides.value = new Set(Object.keys(result.values));
    if (!selectedGroup.value || !groups.value.includes(selectedGroup.value))
      selectedGroup.value = props.group ?? result.fields[0]?.group ?? '';
  } catch (e) {
    if (revision === loadRevision) failure.value = errorText(e);
  } finally {
    if (revision === loadRevision) busy.value = false;
  }
}

// Use server validation as the final boundary and retain optimistic revision checks.
async function save() {
  if (!data.value || !dirty.value.size || busy.value) return;
  busy.value = true;
  failure.value = '';
  const values = Object.fromEntries([...overrides.value].map((key) => [key, draft.value[key]]));
  try {
    const result = await request<RuntimeData>('/api/admin/video/runtime', {
      method: 'PUT',
      query: {
        area: props.area,
        device_id: device.value || undefined,
      },
      body: { revision: data.value.revision, values },
    });
    data.value = result;
    for (const field of result.fields) draft.value[field.name] = result.values[field.name] ?? field.default;
    original.value = { ...result.values };
    overrides.value = new Set(Object.keys(result.values));
    toast(t('设置已保存', 'Settings saved'), 'success');
    emit('saved', props.area);
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Restore a field to the server-defined default by removing its override.
function inherit(field: Field) {
  draft.value[field.name] = field.default;
  overrides.value.delete(field.name);
}

// Keep an edited default as an explicit override until the operator chooses inherit.
function change(field: Field) {
  overrides.value.add(field.name);
}

/** 粘贴网页链接时只提取主机，保留独立的 UDP 映射。 */
function pasteAddress(event: ClipboardEvent, field: Field) {
  if (field.name !== 'SG_RTC_LAN_IP' && field.name !== 'SG_RTC_PUBLIC_HOST') return;
  const text = event.clipboardData?.getData('text/plain').trim();
  if (!text || !/^https?:\/\//i.test(text)) return;
  event.preventDefault();
  if (!URL.canParse(text)) return toast(t('网页地址无效', 'Invalid URL'), 'error');
  draft.value[field.name] = new URL(text).hostname;
  change(field);
}

// Reset the visible group to the current server defaults, leaving other groups intact.
function resetGroup() {
  const group = selectedGroup.value || groups.value[0];
  for (const field of data.value?.fields.filter((field) => field.group === group) ?? []) inherit(field);
}

// Preserve the existing quality-group deep link while keeping device-scoped choices local.
function selectGroup(name: string) {
  selectedGroup.value = name;
  if (props.area !== 'quality' || device.value) return;
  const url = new URL(location.href);
  if (name === groups.value[0]) url.searchParams.delete('group');
  else url.searchParams.set('group', name);
  history.replaceState(history.state, '', url);
}

// Keep route changes reflected when this editor is reused in a parent view.
watch(
  () => props.group,
  (value) => {
    selectedGroup.value = value ?? '';
  },
);
watch(
  () => props.deviceId,
  (value) => {
    device.value = value ?? '';
    void load();
  },
);
onMounted(() => {
  void load();
});
</script>
<template>
  <section class="card stack">
    <header v-if="!compact" class="page-head">
      <div>
        <h2>{{ header }}</h2>
        <p class="muted">
          {{ t('设置由服务端校验，变更按所属分组保存。', 'Settings are validated by the server and saved by group.') }}
        </p>
      </div>
      <button type="button" class="btn" :disabled="busy" @click="load">
        <RefreshCw :class="{ spin: busy }" />
        {{ t('重新加载', 'Reload') }}
      </button>
    </header>
    <div v-if="area === 'quality' && data?.devices" class="toolbar">
      <label class="field flex-1">
        {{ t('应用范围', 'Scope') }}
        <select v-model="device" :disabled="busy" @change="load">
          <option value="">{{ t('全局设置', 'Global settings') }}</option>
          <option v-for="item in data.devices" :key="item.id" :value="item.id">{{ item.name }} · {{ item.id }}</option>
        </select>
      </label>
      <small v-if="device && data.ceiling" class="muted">
        {{ t('全局上限', 'Global ceiling') }} · {{ data.ceiling }} Mbps
      </small>
    </div>
    <nav v-if="groups.length > 1" class="tabs" aria-label="Settings groups">
      <button
        type="button"
        v-for="name in groups"
        :key="name"
        :class="{ active: (selectedGroup || groups[0]) === name }"
        @click="selectGroup(name)"
      >
        {{ groupName(name) }}
        <span class="muted">{{ data?.fields.filter((f) => f.group === name).length }}</span>
      </button>
    </nav>
    <label v-if="data?.fields.length && data.fields.length > 8" class="field">
      {{ t('筛选设置', 'Filter settings') }}
      <input v-model="search" type="search" autocomplete="off" />
    </label>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <div v-if="!data && !failure" class="empty" role="status">{{ t('正在加载设置…', 'Loading settings…') }}</div>
    <div v-else-if="data && !visibleFields.length" class="empty">
      {{ t('没有匹配的设置', 'No matching settings') }}
    </div>
    <form v-else-if="data" class="stack" @submit.prevent="save">
      <div class="form-grid">
        <label v-for="field in visibleFields" :key="field.name" class="field">
          <span>
            {{ t(field.zh, field.en) }}
            <code class="muted">{{ field.name }}</code>
          </span>
          <input
            v-if="field.kind === 'bool'"
            v-model="draft[field.name]"
            class="switch"
            role="switch"
            type="checkbox"
            :disabled="busy || (field.name === 'SG_RTC_ENABLED' && data.ws_only)"
            @change="change(field)"
          />
          <textarea
            v-else-if="field.name === 'login_notice'"
            :value="String(draft[field.name])"
            :maxlength="Number(field.rule) || 240"
            rows="3"
            :disabled="busy"
            @input="
              draft[field.name] = ($event.target as HTMLTextAreaElement).value;
              change(field);
            "
          />
          <input
            v-else-if="field.kind === 'int' || field.kind === 'float'"
            v-model.number="draft[field.name]"
            type="number"
            :min="Array.isArray(field.rule) ? Number(field.rule[0]) : undefined"
            :max="Array.isArray(field.rule) ? Number(field.rule[1]) : undefined"
            :step="field.kind === 'int' ? 1 : 'any'"
            required
            :disabled="busy"
            @change="change(field)"
          />
          <select
            v-else-if="Array.isArray(field.rule)"
            v-model="draft[field.name]"
            :disabled="busy"
            @change="change(field)"
          >
            <option v-for="option in field.rule" :key="String(option)" :value="String(option)">
              {{ String(option) }}
            </option>
          </select>
          <input
            v-else
            v-model="draft[field.name]"
            :maxlength="Number(field.rule) || undefined"
            :required="field.name === 'site_title'"
            :disabled="busy"
            @paste="pasteAddress($event, field)"
            @change="change(field)"
          />
          <small class="muted">
            {{ t('来源', 'Source') }} · {{ field.source }} · {{ t('默认', 'Default') }} ·
            {{ String(field.default) }}
          </small>
          <span v-if="field.name === 'SG_RTC_ENABLED' && data.ws_only" class="muted">
            {{ t('部署模式已禁用 WebRTC', 'WebRTC is disabled by deployment') }}
          </span>
          <span v-else-if="field.name === 'SG_RTC_LAN_IP'" class="muted">
            <strong v-if="draft.SG_RTC_LAN_IP" class="block">UDP {{ draft.SG_RTC_LAN_IP }}:{{ data.rtc_udp_port }}</strong>
            {{
              t(
                '可粘贴内网网页链接。Docker 桥接时请确认这里是宿主机的内网 IPv4。',
                'Paste a LAN URL or enter the Docker host’s LAN IPv4 address.',
              )
            }}
          </span>
          <span v-else-if="field.name === 'SG_RTC_PUBLIC_HOST'" class="muted">
            <strong v-if="draft.SG_RTC_PUBLIC_HOST" class="block break-all">
              UDP {{ draft.SG_RTC_PUBLIC_HOST }}:{{ draft.SG_RTC_PUBLIC_PORT }}
            </strong>
            {{ t('可粘贴网页链接。仅有 HTTP 反代时，请另填能接收 UDP 的地址或留空。',
                 'Paste a URL or enter a host that accepts UDP. Leave empty for HTTP-only proxies.') }}
          </span>
          <span v-else-if="field.name === 'SG_RTC_PUBLIC_PORT'" class="muted">
            {{ t('仅在端口映射不同时修改。网关 UDP ', 'Change only for an external port mapping. Gateway UDP ') }}{{ data.rtc_udp_port }}
          </span>
          <span v-else-if="field.name === 'login_notice'" class="muted">
            {{ t('公告公开可见，请勿填写敏感信息。', 'This notice is public. Do not enter sensitive information.') }}
          </span>
          <button type="button" class="btn" :disabled="busy || !overrides.has(field.name)" @click="inherit(field)">
            <RotateCcw />
            {{ t('继承默认值', 'Inherit default') }}
          </button>
        </label>
      </div>
      <div class="actions">
        <button
          type="button"
          class="btn"
          :disabled="
            busy || !data.fields.some((f) => f.group === (selectedGroup || groups[0]) && overrides.has(f.name))
          "
          @click="resetGroup"
        >
          {{ t('重置当前分组', 'Reset group') }}
        </button>
        <button type="submit" class="btn primary" :disabled="busy || !dirty.size">
          <Save />
          {{ t('保存设置', 'Save settings') }}
          <small v-if="dirty.size">· {{ dirty.size }}</small>
        </button>
      </div>
    </form>
    <details v-if="area === 'site' && data?.diagnostics?.length" class="card">
      <summary>{{ t('部署诊断 · 只读', 'Deployment diagnostics · Read only') }}</summary>
      <p>
        {{ t('浏览器安全环境', 'Browser security context') }} ·
        {{ secureContext ? t('可用', 'Available') : t('建议 HTTPS 或 localhost', 'HTTPS or localhost recommended') }}
      </p>
      <p v-for="row in data.diagnostics" :key="row[0]">
        <code>{{ row[0] }}</code>
        · {{ row[1] }}
      </p>
    </details>
  </section>
</template>

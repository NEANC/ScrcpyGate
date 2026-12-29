<script setup lang="ts">
import { computed, onMounted, ref, watchEffect } from 'vue';
import { ArrowUpRight, Bell, CalendarClock, CalendarX, Radio, RefreshCw, Save, Send, WifiOff } from '@lucide/vue';
import { request } from '../api';
import { dateTime, errorText, t, toast } from '../app';
import labels from './pushLabels.json';

type Params = Record<string, string | boolean | number>;
interface Channel {
  configured: boolean;
  provider: string;
  providers: { name: string; fields: string[] }[];
  params: Params;
  params_set: Record<string, boolean>;
  enabled: boolean;
  method: string;
  events: string[];
  endpoint_host: string;
  headers_set: boolean;
  token_set: boolean;
  template_custom: boolean;
  variables: string[];
  samples: Record<string, { title: string; message: string }>;
}
interface Delivery {
  username: string;
  event: string;
  state: string;
  attempts: number;
  created_at: number;
  next_attempt_at: number;
}
interface Source {
  relay_enabled?: boolean;
  config_name?: string;
  recipient_field?: string;
}
const names: Record<string, string[]> = labels;
const eventIcons = { device_offline: WifiOff, account_expiring: CalendarClock, account_expired: CalendarX, alas_error: Bell };
const hints = computed<Record<string, string>>(() => ({
  alas_error: t('向管理员推送实例崩溃和自动恢复失败', 'Notify admins about crashes and failed recovery'),
  device_offline: t('通知管理员和有查看权限的用户', 'Admins and users with viewing access'),
  account_expiring: t('到期前提醒用户续期', 'Remind users before expiry'),
  account_expired: t('账户到期后通知用户', 'Notify users after expiry'),
}));
const events = computed<Record<string, string>>(() => ({
  alas_error: t('ALAS 实例异常', 'ALAS failure'),
  device_offline: t('设备离线', 'Device offline'),
  account_expiring: t('账户即将到期', 'Account expiring'),
  account_expired: t('账户已到期', 'Account expired'),
}));
const deliveryStates = computed<Record<string, string>>(() => ({
  sent: t('已发送', 'Sent'),
  pending: t('待重试', 'Retrying'),
  failed: t('失败', 'Failed'),
  skipped: t('已跳过', 'Skipped'),
}));
const defaults = JSON.stringify({ user_id: '{qq}', title: '{title}', content: '{message}', event: '{event}' }, null, 2);
const saved = ref<Channel>();
const channel = ref('');
const drafts = ref<Record<string, ReturnType<typeof draftFor>>>({});
const form = computed(() => drafts.value[channel.value]);
const fields = computed(() => saved.value?.providers.find((p) => p.name === channel.value)?.fields ?? []);
const custom = computed(() => channel.value === 'custom');
const qq = computed(() => channel.value === 'gocqhttp');
const same = computed(() => saved.value?.configured && saved.value.provider === channel.value);
const enabled = ref(false);
const chosen = ref<string[]>([]);
const testEvent = ref('test');
const sample = computed(() => saved.value?.samples[testEvent.value]);
const recipient = ref('');
const bodyField = ref<HTMLTextAreaElement>();
const failure = ref('');
const busy = ref(false);
const savedForm = ref('');
const dirty = computed(() => !!saved.value && savedForm.value !== snapshot());
const keep = computed(() => t('已配置，留空保留', 'Saved · leave blank to keep'));
const history = ref<Delivery[]>([]);
const loadingHistory = ref(false);
const historyError = ref('');
const source = ref('');
const relayEnabled = ref(false);
const path = ref('data.user_id');
const profiles = ref<string[]>([]);
const original = ref<Source>();
const sourceError = ref('');
const savingSource = ref(false);
const changed = computed(
  () =>
    original.value && (source.value !== original.value.config_name || path.value !== original.value.recipient_field),
);

// Preserve provider names and field labels even when new ones are added server-side.
function name(key: string) {
  return Object.hasOwn(names, key) ? t(names[key][0], names[key][1]) : key;
}

// Keep each channel's credentials isolated, and keep masked fields empty.
function draftFor(key: string, data: Channel) {
  const current = data.provider === key;
  const params: Params = current ? { ...data.params } : {};
  if (key === 'smtp') {
    params.ssl ??= true;
    params.starttls ??= false;
  }
  return {
    url: '',
    headers: '',
    token: '',
    params,
    clear: [] as string[],
    method: current ? data.method : 'POST',
    template: current && data.template_custom ? '' : defaults,
  };
}

// Compare all drafts so a switch back cannot silently discard edits.
function snapshot() {
  return JSON.stringify([channel.value, enabled.value, chosen.value, drafts.value]);
}

// Use the normalized public response as the sole saved state.
function apply(data: Channel) {
  saved.value = data;
  channel.value = data.provider;
  enabled.value = data.enabled;
  chosen.value = [...data.events];
  drafts.value = Object.fromEntries(data.providers.map((p) => [p.name, draftFor(p.name, data)]));
  savedForm.value = snapshot();
}

// Prevent leaving only while there are unsaved edits.
function warn(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}
watchEffect((clean) => {
  if (!dirty.value && !changed.value) return;
  window.addEventListener('beforeunload', warn);
  clean(() => window.removeEventListener('beforeunload', warn));
});

// Validate JSON before the form can overwrite a saved notification.
function object(text: string) {
  if (!text.trim()) return null;
  const result = JSON.parse(text);
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.keys(result).length) {
    throw new Error(
      t('请输入非空 JSON 对象，或留空保留原值。', 'Enter a non-empty JSON object, or leave blank to keep.'),
    );
  }
  return result;
}

// Insert at the caret, preserving the surrounding message.
function insert(key: string) {
  const input = bodyField.value!;
  input.focus();
  input.setRangeText('{' + key + '}', input.selectionStart, input.selectionEnd, 'end');
  form.value.template = input.value;
}

// Request explicit removals independently of blank values.
async function save() {
  if (busy.value) return;
  const { params, clear, headers, url, token, method, template } = form.value;
  busy.value = true;
  failure.value = '';
  try {
    if (enabled.value && !chosen.value.length)
      throw new Error(t('请至少选择一个推送事件', 'Select at least one event'));
    if (channel.value === 'smtp' && params.ssl === params.starttls)
      throw new Error(t('请选择 SSL 或 STARTTLS 其中一项', 'Choose either SSL or STARTTLS'));
    const values = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== ''));
    if (clear.some((key) => (key === 'headers' ? headers.trim() : key === 'token' ? token : values[key.slice(6)]))) {
      throw new Error(t('请勿同时填写和清除同一项', 'Choose either replacement or removal'));
    }
    const data = await request<Channel>('/api/admin/push', {
      method: 'PUT',
      body: {
        provider: channel.value,
        url: custom.value || qq.value ? url : '',
        token: qq.value ? token : '',
        method: custom.value ? method : 'POST',
        template: custom.value ? object(template) : null,
        headers: object(headers) ?? {},
        params: values,
        clear,
        events: chosen.value,
        enabled: enabled.value,
      },
    });
    apply(data);
    toast(t('推送配置已保存', 'Notification settings saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Test only the persisted channel, including when automatic delivery is off.
async function test() {
  if (busy.value || dirty.value || !saved.value?.configured) return;
  busy.value = true;
  try {
    await request('/api/admin/push/test', {
      method: 'POST',
      body: { recipient: recipient.value, event: testEvent.value },
      timeout: 30000,
    });
    toast(t('测试通知已发送', 'Test notification sent'), 'success');
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}

// ALAS is optional. Its catalog must never block the notification settings.
async function loadSource() {
  sourceError.value = '';
  try {
    const [current, catalog] = await Promise.all([
      request<Source>('/api/admin/push/alas-template'),
      request<{ configs: string[] }>('/api/admin/alas/configs'),
    ]);
    relayEnabled.value = !!current.relay_enabled;
    source.value = current.config_name || '';
    path.value = current.recipient_field || 'data.user_id';
    profiles.value = [...new Set([source.value, ...(catalog.configs ?? [])].filter(Boolean))];
    original.value = { config_name: source.value, recipient_field: path.value };
  } catch (e) {
    sourceError.value = errorText(e);
  }
}

// The server replaces just the recipient path in the selected template.
async function saveSource() {
  if (!changed.value || savingSource.value) return;
  savingSource.value = true;
  sourceError.value = '';
  try {
    const body = { config_name: source.value, recipient_field: path.value.trim() };
    await request('/api/admin/push/alas-template', { method: 'PUT', body });
    original.value = body;
    path.value = body.recipient_field;
    toast(t('ALAS 模板已保存', 'ALAS template saved'), 'success');
  } catch (e) {
    sourceError.value = errorText(e);
  } finally {
    savingSource.value = false;
  }
}

// Reload delivery metadata separately from unsaved settings.
async function deliveries() {
  if (loadingHistory.value) return;
  loadingHistory.value = true;
  historyError.value = '';
  try {
    history.value = (await request<{ items: Delivery[] }>('/api/admin/push/deliveries')).items;
  } catch (e) {
    historyError.value = errorText(e);
  } finally {
    loadingHistory.value = false;
  }
}

// Fetch the provider catalog with the current public configuration.
async function load() {
  failure.value = '';
  try {
    apply(await request<Channel>('/api/admin/push'));
  } catch (e) {
    failure.value = errorText(e);
  }
}
onMounted(() => {
  void load();
  void deliveries();
  void loadSource();
});
</script>
<template>
  <div class="page push-page">
    <header class="page-head">
      <div>
        <h1>{{ t('通知推送', 'Notifications') }}</h1>
        <p>{{ t('通过 OnePush 发送设备、账户和 ALAS 提醒。', 'Deliver device, account and ALAS alerts via OnePush.') }}</p>
      </div>
    </header>
    <div v-if="failure && !saved" class="actions">
      <p class="error" role="alert">{{ failure }}</p>
      <button class="btn" @click="load">{{ t('重试', 'Retry') }}</button>
    </div>
    <div class="push-layout">
      <form class="stack" v-if="saved" @submit.prevent="save">
        <fieldset class="card stack" :disabled="busy">
          <div class="page-head">
            <h2><Radio />{{ t('推送渠道', 'Delivery channel') }}</h2>
            <span class="tag" :class="{ success: saved.enabled }">
              {{
                saved.enabled
                  ? t('已启用', 'Enabled')
                  : saved.configured
                    ? t('已停用', 'Disabled')
                    : t('未配置', 'Not configured')
              }}
            </span>
          </div>
          <select name="channel" v-model="channel" :aria-label="t('推送渠道', 'Channel')">
            <option v-for="p in saved.providers" :key="p.name" :value="p.name">{{ name(p.name) }}</option>
          </select>
          <p v-if="saved.configured && !same" class="tag warning">
            {{ t('保存后将替换原渠道及其凭据。', 'Saving replaces the previous channel and credentials.') }}
          </p>
          <template v-if="custom || qq">
            <label class="field">
              {{ t('接口地址', 'Endpoint') }}
              <input
                type="url"
                autocomplete="off"
                v-model.trim="form.url"
                :required="!same"
                :placeholder="
                  same
                    ? saved.endpoint_host + ' · ' + keep
                    : custom
                      ? 'https://example.com/notify'
                      : 'http://napcat:3000'
                "
              />
              <small class="muted">
                {{
                  custom
                    ? t(
                        '公网地址须使用 HTTPS，内网主机需加入允许列表。',
                        'Use HTTPS for public URLs. Allowlist private hosts first.',
                      )
                    : t('自动追加 /send_msg。', 'Appends /send_msg automatically.')
                }}
              </small>
            </label>
            <label v-if="custom" class="field">
              {{ t('请求方法', 'Method') }}
              <select v-model="form.method">
                <option>POST</option>
                <option>GET</option>
              </select>
            </label>
            <template v-else>
              <label class="field">
                {{ name('token') }}
                <input
                  type="password"
                  autocomplete="new-password"
                  v-model="form.token"
                  :placeholder="same && saved.token_set ? keep : ''"
                />
              </label>
              <label v-if="same && saved.token_set" class="toolbar">
                <input type="checkbox" value="token" v-model="form.clear" />
                {{ t('清除已有令牌', 'Clear saved token') }}
              </label>
            </template>
          </template>
          <div v-else class="form-grid" :key="channel">
            <div v-for="key in fields" :key="key">
              <label v-if="key === 'ssl' || key === 'starttls'" class="toolbar">
                <input type="checkbox" v-model="form.params[key]" />
                {{ name(key) }}
              </label>
              <template v-else>
                <label class="field">
                  {{ name(key) }}
                  <input
                    v-if="key === 'port'"
                    type="number"
                    min="1"
                    max="65535"
                    :name="key"
                    v-model.number="form.params[key]"
                  />
                  <input
                    v-else
                    :type="/token|secret|password|key$|sign|webhook/.test(key) ? 'password' : 'text'"
                    :name="key"
                    autocomplete="new-password"
                    v-model.trim="form.params[key]"
                    :placeholder="same && saved.params_set[key] ? keep : ''"
                  />
                </label>
                <label v-if="same && saved.params_set[key] && !saved.params[key]" class="toolbar">
                  <input type="checkbox" :value="'param:' + key" v-model="form.clear" />
                  <small>{{ t('清除已有值', 'Clear saved value') }}</small>
                </label>
              </template>
            </div>
          </div>
          <details>
            <summary>{{ t('请求头', 'Request headers') }} · JSON</summary>
            <textarea
              v-model="form.headers"
              rows="3"
              aria-label="Headers"
              spellcheck="false"
              :placeholder="same && saved.headers_set ? keep : '{}'"
            />
            <label v-if="same && saved.headers_set" class="toolbar">
              <input type="checkbox" value="headers" v-model="form.clear" />
              {{ t('清除已有请求头', 'Clear saved headers') }}
            </label>
          </details>
          <details v-if="custom">
            <summary>
              {{ form.method === 'GET' ? t('查询参数', 'Query parameters') : t('消息模板', 'Message template') }}
              · JSON
            </summary>
            <textarea
              v-model="form.template"
              ref="bodyField"
              rows="7"
              aria-label="Template"
              spellcheck="false"
              :placeholder="keep"
            />
            <div class="actions">
              <button type="button" class="tag" v-for="key in saved.variables" :key="key" @click="insert(key)">
                {{ '{' + key + '}' }}
              </button>
              <button type="button" @click="form.template = defaults">
                {{ t('恢复默认模板', 'Reset template') }}
              </button>
            </div>
          </details>
        </fieldset>
        <fieldset class="card stack" :disabled="busy">
          <div class="page-head">
            <h2><Bell />{{ t('自动推送', 'Automatic alerts') }}</h2>
            <label class="toolbar">
              {{ t('启用', 'Enable') }}
              <input type="checkbox" role="switch" v-model="enabled" class="switch" />
            </label>
          </div>
          <div>
            <label v-for="(text, event) in events" :key="event" class="event-row">
              <component :is="eventIcons[event as keyof typeof eventIcons]" class="text-accent" />
              <span><b>{{ text }}</b><small class="muted block">{{ hints[event] }}</small></span>
              <input type="checkbox" class="switch" role="switch" v-model="chosen" :value="event" />
            </label>
          </div>
          <p v-if="failure" class="error" role="alert">{{ failure }}</p>
          <div class="actions">
            <button class="btn primary" type="submit">
              <Save />
              {{ t('保存渠道与自动推送', 'Save channel and alerts') }}
            </button>
            <small class="muted" v-if="dirty">{{ t('有未保存的更改', 'Unsaved changes') }}</small>
          </div>
        </fieldset>
      </form>
      <div class="stack">
        <form class="card stack" v-if="saved" @submit.prevent="test">
          <div class="page-head">
            <h2><Send />{{ t('测试推送', 'Test delivery') }}</h2>
            <a href="/users">{{ t('管理收件人', 'Manage recipients') }}<ArrowUpRight /></a>
          </div>
          <label class="field">
            {{ t('模拟事件', 'Sample event') }}
            <select v-model="testEvent" :aria-label="t('模拟事件', 'Sample event')">
              <option value="test">{{ t('连通性测试', 'Connectivity test') }}</option>
              <option v-for="(text, event) in events" :value="event" :key="event">{{ text }}</option>
            </select>
          </label>
          <div class="rounded-xl bg-surface p-3.5" v-if="sample">
            <b>{{ sample.title }}</b>
            <p>{{ sample.message }}</p>
          </div>
          <label class="field">
            {{ t('测试收件人', 'Recipient') }}
            <input
              type="text"
              autocomplete="off"
              v-model.trim="recipient"
              :required="qq"
              :pattern="qq ? '[0-9]{5,15}' : undefined"
              :placeholder="qq ? 'QQ' : t('留空使用已保存的目标', 'Leave blank to use saved recipient')"
            />
          </label>
          <small v-if="dirty || !saved.configured" class="muted">
            {{ t('保存渠道后即可测试，无需启用自动推送。', 'Save your channel to test. Alerts can stay off.') }}
          </small>
          <button type="submit" name="test" class="btn" :disabled="busy || dirty || !saved.configured">
            <Send />
            {{ t('发送测试', 'Send test') }}
          </button>
        </form>
        <form class="card stack" @submit.prevent="saveSource">
          <div class="page-head">
            <h2>{{ t('ALAS 错误推送', 'ALAS error notifications') }}</h2>
            <a href="/alas">{{ t('管理 ALAS', 'Manage ALAS') }}<ArrowUpRight /></a>
          </div>
          <p v-if="relayEnabled">{{ t('已通过网关转发，QQ 模板同步已暂停。', 'Gateway relay is active. QQ template sync is paused.') }}</p>
          <template v-else>
            <small class="muted">{{ t('由 ALAS 独立发送，仅用于新绑定。', 'ALAS sends these independently for new bindings.') }}</small>
            <label class="field">
              {{ t('模板配置', 'Source profile') }}
            <select v-model="source" :disabled="!original || savingSource">
              <option value="">{{ t('不自动配置', 'Disabled') }}</option>
              <option v-for="p in profiles" :key="p">{{ p }}</option>
            </select>
          </label>
          <label v-if="source" class="field">
            {{ t('收件人字段', 'Recipient field') }}
            <input required v-model.trim="path" :disabled="savingSource" />
            <small class="muted">
              {{ t('仅替换 OnePushConfig 中的收件 QQ。', 'Only the recipient QQ in OnePushConfig is replaced.') }}
            </small>
          </label>
          <p v-if="sourceError" role="alert" class="error">{{ sourceError }}</p>
          <button class="btn" type="button" v-if="sourceError && !original" @click="loadSource">
            {{ t('重试', 'Retry') }}
          </button>
          <button v-else class="btn" :disabled="savingSource || !changed">
            {{ t('保存 ALAS 模板', 'Save ALAS template') }}
          </button>
          </template>
        </form>
        <section class="card stack">
          <div class="page-head">
            <div>
              <h2>{{ t('最近投递', 'Recent deliveries') }}</h2>
              <p>{{ t('自动事件投递，测试请求不计入', 'Automatic deliveries only. Tests are not listed.') }}</p>
            </div>
            <button class="btn" @click="deliveries" :disabled="loadingHistory">
              <RefreshCw />
              {{ t('刷新', 'Refresh') }}
            </button>
          </div>
          <p v-if="historyError" role="alert" class="error">{{ historyError }}</p>
          <p v-else-if="!history.length" class="empty">{{ t('暂无投递记录', 'No deliveries yet') }}</p>
          <div v-for="(row, i) in history" :key="i" class="page-head delivery">
            <div>
              <b>{{ row.username }}</b>
              · {{ events[row.event] || row.event }}
              <p class="muted">
                {{ dateTime(row.created_at) }} · {{ t('尝试次数', 'Attempts') }} {{ row.attempts }}
                <span v-if="row.state === 'pending' && row.next_attempt_at">
                  · {{ t('重试时间', 'Retry at') }} {{ dateTime(row.next_attempt_at) }}
                </span>
              </p>
            </div>
            <span class="tag" :class="{ success: row.state === 'sent', danger: row.state === 'failed' }">
              {{ deliveryStates[row.state] || row.state }}
            </span>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
<style scoped>
.push-page { max-width: 1100px; container-type: inline-size; }
.push-layout { display: grid; gap: 18px; align-items: start; }
@container (min-width: 800px) {
  .push-layout { grid-template-columns: minmax(0, 1.35fr) minmax(310px, 1fr); }
}
h2, a { display: inline-flex; align-items: center; gap: 7px; }
h2 svg, a { color: var(--primary); }
a { font-size: var(--ui-font); }
.event-row { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 12px; padding: 10px 0; cursor: pointer; }
.event-row + .event-row, .delivery, details { border-top: 1px solid var(--border); }
.delivery, details { padding-top: 10px; }
.delivery, p { overflow-wrap: anywhere; }
fieldset { margin: 0; min-inline-size: 0; }
summary {
  cursor: pointer;
  font-weight: var(--ui-weight);
}
textarea {
  font-family: monospace;
  margin: 10px 0;
}
</style>

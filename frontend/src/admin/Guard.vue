<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Activity, RefreshCw, Save, ShieldCheck, SlidersHorizontal } from '@lucide/vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';

interface Policy {
  enabled: boolean;
  captcha_enabled: boolean;
  captcha_after_failures: number;
  lockout_threshold: number;
  failure_window_seconds: number;
  lockout_seconds: number;
  captcha_ttl_seconds: number;
  captcha_issue_interval_seconds: number;
  captcha_bits_base: number;
  captcha_bits_step: number;
  captcha_bits_max: number;
}
interface Entry {
  key: string;
  ip: string;
  failures: number;
  retry_after?: number;
}
interface Snapshot {
  active: Entry[];
  locked: Entry[];
  config: Policy;
  defaults: Policy;
  overridden: string[];
  deployment_configured: boolean;
}
type Key = Exclude<keyof Policy, 'enabled' | 'captcha_enabled'>;
const url = '/api/admin/login-guard';
const draft = ref<Policy>();
const data = ref<Snapshot>();
const failure = ref('');
const busy = ref(false);
const elapsed = ref(0);
const cost = ref(0);
const testing = ref(false);
let timer: number;
const fields = computed<[Key, string, number, number][]>(() => [
  ['captcha_after_failures', t('触发验证的失败次数', 'Failures before verification'), 1, 100],
  ['lockout_threshold', t('临时封禁阈值', 'Lockout threshold'), 1, 100],
  ['failure_window_seconds', t('统计窗口', 'Failure window'), 1, 86400],
  ['lockout_seconds', t('封禁时长', 'Lockout duration'), 1, 86400],
  ['captcha_ttl_seconds', t('验证有效期（秒）', 'Challenge lifetime (s)'), 10, 3600],
  ['captcha_issue_interval_seconds', t('签发间隔（秒）', 'Issue interval (s)'), 0, 60],
  ['captcha_bits_base', t('初始难度（bits）', 'Initial difficulty (bits)'), 8, 26],
  ['captcha_bits_step', t('失败追加难度（bits）', 'Step (bits)'), 0, 8],
  ['captcha_bits_max', t('最大难度（bits）', 'Maximum (bits)'), 8, 28],
]);
const profiles = computed(
  () =>
    [
      [t('宽松', 'Relaxed'), 3, 10, 1800, 300, 12, 1, 14],
      [t('标准', 'Standard'), 1, 3, 900, 300, 14, 2, 18],
      [t('严格', 'Strict'), 1, 2, 3600, 900, 16, 3, 22],
    ] as const,
);
const units = ref<Partial<Record<Key, number>>>({});
const changes = computed(() =>
  Object.fromEntries(Object.entries(draft.value ?? {}).filter(([k, v]) => v !== data.value?.config[k as keyof Policy])),
);
const dirty = computed(() => Object.keys(changes.value).length > 0);

// Keep values in seconds regardless of how the user chooses to display them.
function setPolicy(policy: Policy) {
  draft.value = { ...policy };
  for (const key of ['failure_window_seconds', 'lockout_seconds'] as const) {
    units.value[key] = [3600, 60, 1].find((u) => policy[key] % u === 0) ?? 1;
  }
}

// Presets populate a draft. They never apply changes without an explicit save.
function preset([
  ,
  captcha_after_failures,
  lockout_threshold,
  failure_window_seconds,
  lockout_seconds,
  captcha_bits_base,
  captcha_bits_step,
  captcha_bits_max,
]: (typeof profiles.value)[number]) {
  setPolicy({
    enabled: true,
    captcha_enabled: true,
    captcha_after_failures,
    lockout_threshold,
    failure_window_seconds,
    lockout_seconds,
    captcha_ttl_seconds: 120,
    captcha_issue_interval_seconds: 2,
    captcha_bits_base,
    captcha_bits_step,
    captcha_bits_max,
  });
}

// Refreshing current lockouts must preserve an unsaved policy edit.
async function refresh(key?: string) {
  if (busy.value) return;
  if (key && !confirm(t('清除此 IP 的临时限制和失败计数？', 'Clear failures and lockout for this IP?'))) return;
  busy.value = true;
  failure.value = '';
  try {
    const next = key
      ? (await request<{ snapshot: Snapshot }>(url + '/unlock', { method: 'POST', body: { key } })).snapshot
      : await request<Snapshot>(url);
    if (!draft.value) setPolicy(next.config);
    else next.config = data.value!.config;
    data.value = next;
    elapsed.value = 0;
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Submit only modified fields so a deployment override continues to apply.
async function save(reset = false) {
  if (busy.value || !draft.value || !data.value) return;
  const v = reset ? data.value.defaults : draft.value;
  failure.value = '';
  if (v.enabled && v.captcha_enabled && v.captcha_after_failures >= v.lockout_threshold) {
    failure.value = t('验证触发次数必须小于封禁阈值', 'Verification must start before lockout');
    return;
  }
  if (v.captcha_bits_base > v.captcha_bits_max) {
    failure.value = t('初始难度不能超过最大难度', 'Initial difficulty exceeds maximum');
    return;
  }
  if (reset && !confirm(t('放弃自定义值并恢复部署设置？', 'Restore deployment settings and discard edits?'))) return;
  if (
    !reset &&
    !v.enabled &&
    data.value.config.enabled &&
    !confirm(t('关闭登录保护和临时登录限制？', 'Turn off login protection and lockouts?'))
  )
    return;
  busy.value = true;
  try {
    data.value = await request<Snapshot>(url, { method: 'PUT', body: reset ? { reset: true } : changes.value });
    setPolicy(data.value.config);
    elapsed.value = 0;
    toast(t('登录保护已保存', 'Login policy saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Estimate local Web Crypto latency on dummy bytes without requesting a real login challenge.
async function benchmark() {
  if (testing.value) return;
  testing.value = true;
  try {
    const bytes = new Uint8Array(96);
    const start = performance.now();
    for (let i = 0; i < 32; i++)
      await Promise.all(Array.from({ length: 64 }, () => crypto.subtle.digest('SHA-256', bytes)));
    cost.value = (performance.now() - start) / 2048;
  } catch {
    toast(t('当前浏览器无法试算', 'Web Crypto unavailable'), 'error');
  } finally {
    testing.value = false;
  }
}
onMounted(() => {
  void refresh();
  timer = window.setInterval(() => {
    if (data.value?.locked.length && !document.hidden) {
      elapsed.value++;
      if (data.value.locked.some((e) => e.retry_after === elapsed.value)) void refresh();
    }
  }, 1000);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>
<template>
  <div class="guard-layout">
    <section class="card stack">
      <header class="page-head">
        <h2 class="toolbar"><ShieldCheck class="text-accent" />{{ t('登录保护', 'Login protection') }}</h2>
        <small class="tag" v-if="data">
          {{
            data.overridden.length
              ? t('后台自定义', 'Custom')
              : data.deployment_configured
                ? t('部署配置', 'Deployment')
                : t('系统默认', 'Default')
          }}
        </small>
      </header>
      <p v-if="failure" role="alert" class="error">{{ failure }}</p>
      <form v-if="draft" @submit.prevent="save()">
        <fieldset class="m-0 min-w-0 border-none p-0 stack" :disabled="busy">
          <div class="toolbar">
            <label class="toolbar">
              <input type="checkbox" class="switch" v-model="draft.enabled" />
              {{ t('登录保护', 'Protection') }}
            </label>
            <label class="toolbar">
              <input type="checkbox" class="switch" v-model="draft.captcha_enabled" />
              {{ t('人机验证', 'Human verification') }} · PoW
            </label>
          </div>
          <div class="page-head">
            <h3>{{ t('保护强度', 'Protection level') }}</h3>
            <div class="actions">
              <button type="button" class="btn" v-for="p in profiles" :key="p[0]" @click="preset(p)">
                {{ p[0] }}
              </button>
            </div>
          </div>
          <div class="guard-fields">
            <template v-for="[key, name, min, max] in fields" :key="key">
              <h3 v-if="key === 'captcha_ttl_seconds'" class="col-span-full">{{ t('人机验证', 'Human verification') }} · PoW</h3>
              <div class="field">
                <label :for="key">{{ name }}</label>
                <div class="flex gap-2">
                  <input
                    v-if="units[key]"
                    :id="key"
                    required
                    type="number"
                    :name="key"
                    :min="min / units[key]!"
                    :max="max / units[key]!"
                    step="any"
                    :value="draft[key] / units[key]!"
                    @input="draft[key] = Math.round(($event.target as HTMLInputElement).valueAsNumber * units[key]!)"
                  />
                  <input
                    v-else
                    :id="key"
                    required
                    type="number"
                    :name="key"
                    :min="min"
                    :max="max"
                    v-model.number="draft[key]"
                  />
                  <select v-if="units[key]" v-model="units[key]" :aria-label="name + t('单位', ' unit')" class="max-w-24">
                    <option :value="1">{{ t('秒', 's') }}</option>
                    <option :value="60">{{ t('分钟', 'min') }}</option>
                    <option :value="3600">{{ t('小时', 'h') }}</option>
                  </select>
                </div>
              </div>
            </template>
          </div>
          <div class="toolbar">
            <button type="button" class="btn" :disabled="testing" @click="benchmark">
              {{ t('本机试算', 'Benchmark') }}
            </button>
            <span class="muted" v-if="cost">
              {{ t('预计每题', 'Estimated per challenge') }}
              {{ Math.round(cost * 2 ** draft.captcha_bits_base) }} –
              {{ Math.round(cost * 2 ** draft.captcha_bits_max) }} ms
            </span>
            <span
              v-if="cost * 2 ** draft.captcha_bits_max >= Math.min(30000, draft.captcha_ttl_seconds * 1000 - 1000)"
              class="error"
            >
              {{ t('当前难度可能导致验证超时', 'Verification may time out') }}
            </span>
          </div>
          <div class="actions">
            <button class="btn primary" :disabled="!dirty">
              <Save />
              {{ t('保存设置', 'Save settings') }}
            </button>
            <button type="button" class="btn" @click="save(true)">
              {{ t('恢复默认', 'Restore defaults') }}
            </button>
          </div>
        </fieldset>
      </form>
    </section>
    <aside class="stack">
      <section v-if="data" class="card stack">
        <h2 class="toolbar"><SlidersHorizontal class="text-accent" />{{ t('当前策略', 'Current policy') }}</h2>
        <p v-if="!data.config.enabled" class="muted">{{ t('登录保护已关闭', 'Login protection is off') }}</p>
        <dl v-else class="stack">
          <div class="page-head">
            <dt>{{ t('人机验证', 'Human verification') }}</dt>
            <dd>{{ data.config.captcha_enabled ? t('失败次数', 'Failures') + ' ≥ ' + data.config.captcha_after_failures : t('关闭', 'Off') }}</dd>
          </div>
          <div class="page-head">
            <dt>{{ t('临时封禁阈值', 'Lockout threshold') }}</dt>
            <dd>{{ data.config.lockout_threshold }} / {{ data.config.failure_window_seconds }} s</dd>
          </div>
          <div class="page-head">
            <dt>{{ t('封禁时长', 'Lockout duration') }}</dt>
            <dd>{{ data.config.lockout_seconds }} s</dd>
          </div>
        </dl>
      </section>
      <section class="card stack">
        <header class="page-head">
          <h2 class="toolbar"><Activity class="text-accent" />{{ t('登录限制', 'Lockouts') }} · {{ data?.locked.length ?? 0 }}</h2>
          <button class="btn" :disabled="busy" @click="refresh()">
            <RefreshCw />
            {{ t('刷新', 'Refresh') }}
          </button>
        </header>
        <template v-if="data">
          <div v-for="e in [...data.locked, ...data.active]" :key="e.key" class="page-head">
            <div>
              <b>{{ e.ip }}</b>
              <p>
                {{
                  e.retry_after
                    ? t('剩余 ', 'Remaining ') + Math.max(0, e.retry_after - elapsed) + 's'
                    : t('失败次数 ', 'Failures ') + e.failures
                }}
              </p>
            </div>
            <button class="btn" :disabled="busy" @click="refresh(e.key)">
              {{ e.retry_after ? t('解除', 'Unlock') : t('清除', 'Clear') }}
            </button>
          </div>
          <p v-if="!data.locked.length && !data.active.length" class="empty">
            {{ t('当前没有封禁或失败计数', 'No current lockouts or failures') }}
          </p>
        </template>
      </section>
    </aside>
  </div>
</template>
<style scoped>
.guard-layout { display: grid; align-items: start; gap: 18px; max-width: 1100px; width: 100%; margin: auto; }
.guard-fields { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 214px), 1fr)); }
@container (min-width: 800px) {
  .guard-layout { grid-template-columns: minmax(0, 1.35fr) minmax(310px, 1fr); }
}
</style>

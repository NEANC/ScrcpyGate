<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import {
  ArrowUpRight, Bell, Bot, Ellipsis, MonitorPlay, Plus, RefreshCw, Search, Smartphone,
} from '@lucide/vue';
import { request } from '../api';
import { deviceStatus } from '../mirror/model';
import { dateTime, errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import AuditDetail from './AuditDetail.vue';
import { label, tone, type Audit } from './audit';

interface Device {
  id: string;
  public_id: string;
  name: string;
  enabled: boolean;
  adb_state: string;
  adb_ok: boolean;
  address?: string;
  last_checked_at?: number;
  last_seen_at?: number;
  session: { running: boolean } | null;
}
interface Snapshot {
  updated_at: number;
  devices: Device[];
  users: { is_active: boolean }[];
  active_sessions: {
    client_id: string;
    device_name: string;
    device_id: string;
    username: string;
    has_control: boolean;
    connected_at: number;
  }[];
  logging_health: {
    listener_alive: boolean;
    dropped_records: number;
    file_active: boolean;
    file_configured: boolean;
    queue_depth: number;
    queue_capacity: number;
  };
  attention: { kind: string; target: string; severity: string; href: string; days?: number }[];
  alas: {
    enabled: boolean;
    status: string;
    running_count: number;
    config_count: number;
    checked_at?: number;
    bindings: { config_name: string; device_id: string }[];
    config_statuses: { config: string; status: string; device_id: string; ok?: boolean; task?: string }[];
  };
  recent_activities: Audit[];
}
const data = ref<Snapshot>();
const busy = ref(false);
const failure = ref('');
const actionError = ref('');
const audit = ref<Audit>();
const selected = ref<Device>();
const channel = new AbortController();
let clock: number;
const search = ref('');
const filter = ref('all');

function time(seconds?: number) {
  return seconds ? new Date(seconds * 1000).toTimeString().slice(0, 8) : '—';
}
function relative(since: number) {
  const minutes = Math.floor((data.value!.updated_at - since) / 60);
  if (minutes < 1) return t('刚刚', 'Just now');
  if (minutes < 60) return t(`${minutes} 分钟前`, `${minutes} min ago`);
  return dateTime(since);
}

// A cast can have multiple clients. Join by public ID; the private ID is only for admin operations.
const rows = computed(() => {
  const { devices, active_sessions, alas } = data.value!;
  const clients = new Map<string, Snapshot['active_sessions']>();
  for (const viewer of active_sessions) {
    if (!clients.has(viewer.device_id)) clients.set(viewer.device_id, []);
    clients.get(viewer.device_id)!.push(viewer);
  }
  const profiles = new Map(alas.config_statuses.map((profile) => [profile.config, profile]));
  const names = new Map<string, Set<string>>();
  for (const { device_id, config_name } of alas.bindings) {
    if (!names.has(device_id)) names.set(device_id, new Set());
    names.get(device_id)!.add(config_name);
  }
  return devices.map((device) => {
    const viewers = clients.get(device.public_id) ?? [];
    const configs = Array.from(names.get(device.public_id) ?? [], (config) =>
      profiles.get(config) ?? { config, status: 'unknown', ok: true });
    const state = !device.enabled ? 'disabled' : device.adb_ok ? 'online'
      : ['unknown', 'connecting'].includes(device.adb_state) ? 'unknown' : 'offline';
    const casting = !!device.session?.running || viewers.length > 0;
    const alasError = configs.some((c) => ['danger', 'warning'].includes(tone(c.status)) ||
      (c.ok === false && !['unknown', 'disabled', 'stopped', 'unconfigured', 'expired'].includes(c.status)));
    return {
      device, viewers, configs, state, casting, alasError,
      controller: viewers.find((v) => v.has_control)?.username || t('无人控制', 'No controller'),
      url: '/mirror?device=' + encodeURIComponent(device.public_id),
    };
  }).sort((a, b) => a.device.name.localeCompare(b.device.name, 'zh-CN', { numeric: true }));
});
const sessions = computed(() => rows.value.filter((row) => row.casting));
const filters = computed(() => ({
  all: t('全部', 'All'), online: t('在线', 'Online'), offline: t('离线', 'Offline'),
  disabled: t('已停用', 'Disabled'), unknown: t('未检查', 'Not checked'),
  casting: t('投屏中', 'Casting'), alasError: t('ALAS 异常', 'ALAS issues'),
}));
function matches(row: (typeof rows.value)[number], key: string) {
  return key === 'all' || row.state === key || (key === 'casting' && row.casting) || (key === 'alasError' && row.alasError);
}
const counts = computed(() => {
  const result: Record<string, number> = { all: rows.value.length };
  for (const row of rows.value) {
    for (const key of [row.state, row.casting && 'casting', row.alasError && 'alasError']) {
      if (key) result[key] = (result[key] || 0) + 1;
    }
  }
  return result;
});
const visible = computed(() => {
  const query = search.value.trim().toLowerCase();
  return rows.value.filter((row) => matches(row, filter.value) && (!query ||
    [row.device.name, row.device.address, row.device.public_id, ...row.configs.map((c) => c.config)]
      .some((value) => value?.toLowerCase().includes(query))));
});
const deviceNote = computed(() => {
  const { offline = 0, disabled, unknown } = counts.value;
  return [offline + t(' 台离线或不可用', ' offline or unavailable'), disabled && disabled + t(' 台停用', ' disabled'),
    unknown && unknown + t(' 台未检查', ' unchecked'), t('数据来自设备服务', 'Source: device service')].filter(Boolean).join(' · ');
});
const attentionNote = computed(() => {
  const units: Record<string, string> = {
    account_expiring: t(' 个账号即将到期', ' accounts expiring soon'), account_expired: t(' 个账号已过期', ' accounts expired'),
    device_offline: t(' 台设备离线', ' devices offline'), alas_error: t(' 个 ALAS 异常', ' ALAS issues'),
  };
  const totals = new Map<string, number>();
  for (const { kind } of data.value!.attention) totals.set(kind, (totals.get(kind) ?? 0) + 1);
  return Array.from(totals, ([kind, n]) => n + (units[kind] || ` ${kind}`)).join(' · ') || t('当前没有需要处理的事项', 'Nothing needs attention');
});
const summary = computed(() => {
  const { devices, alas, attention } = data.value!;
  return [
    { name:t('设备可用性','Device availability'), icon:Smartphone, value:`${counts.value.online || 0} / ${devices.length}`, note:deviceNote.value, url:'/devices' },
    { name:t('投屏会话','Casting sessions'), icon:MonitorPlay, value:sessions.value.length, note:t('实时会话数据来自服务端','Live sessions from the server'), url:'#viewers' },
    { name:t('ALAS 服务','ALAS service'), icon:Bot, value:alas.enabled ? label('status',alas.status) : t('未启用','Off'), note:`${alas.config_count} ${t('个配置 · 最近检查','profiles · Checked')} ${time(alas.checked_at)}`, url:'/alas' },
    { name:t('待处理事项','Needs attention'), icon:Bell, value:attention.length, note:attentionNote.value, url:'#attention' },
  ];
});
const alerts = computed<Record<string, string>>(() => ({
  account_expiring: t('账号即将到期', 'Account expiring'),
  account_expired: t('账户已到期', 'Account expired'),
  device_offline: t('设备离线', 'Device offline'),
  alas_error: t('ALAS 连接异常', 'ALAS unavailable'),
}));
const health = computed(() => data.value?.logging_health);
const logWarning = computed(
  () =>
    health.value &&
    (!health.value.listener_alive ||
      health.value.dropped_records > 0 ||
      (health.value.file_configured && !health.value.file_active)),
);
const configs = computed(() => rows.value.find(({ device }) => device.id === selected.value?.id)?.configs ?? []);

// Only a user refresh, initial load or an ALAS operation should trigger remote discovery.
async function refresh(probe = true) {
  if (busy.value || channel.signal.aborted) return;
  busy.value = true;
  failure.value = '';
  try {
    data.value = await request<Snapshot>('/api/admin/dashboard/snapshot', {
      query: { runtime: probe ? 1 : 0 },
      signal: channel.signal,
    });
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Keep the action menu stable until the operator decides.
function poll() {
  if (!document.hidden && !selected.value) void refresh(false);
}
onMounted(() => {
  void refresh();
  clock = window.setInterval(poll, 30000);
  document.addEventListener('visibilitychange', poll);
});
onBeforeUnmount(() => {
  window.clearInterval(clock);
  document.removeEventListener('visibilitychange', poll);
  channel.abort();
});

// Use administrative IDs only for mutations, never in public workbench links.
async function act(device: Device, operation: 'cast' | 'toggle' | 'start' | 'stop', config?: string) {
  if (busy.value) return;
  const cast = operation === 'cast';
  const toggle = operation === 'toggle';
  if (cast && !confirm(t('关闭此设备上所有人的投屏？', 'Stop casting for everyone on this device?'))) return;
  if (toggle && device.enabled && !confirm(t('停用设备并断开投屏？', 'Disable this device and disconnect viewers?')))
    return;
  busy.value = true;
  actionError.value = '';
  try {
    if (toggle)
      await request('/api/admin/devices', {
        method: 'PUT',
        body: { device_id: device.id, enabled: !device.enabled },
      });
    else if (cast)
      await request('/api/devices/' + encodeURIComponent(device.public_id) + '/mirror/stop', { method: 'POST' });
    else {
      const result = await request<{ ok: boolean; error: string }>('/api/admin/alas/toggle', {
        method: 'POST',
        body: { config_name: config, device_id: device.id, action: operation },
      });
      if (!result.ok) throw new Error(result.error || t('ALAS 操作失败', 'ALAS operation failed'));
    }
    selected.value = undefined;
    toast(t('操作成功', 'Done'), 'success');
  } catch (e) {
    actionError.value = errorText(e);
    return;
  } finally {
    busy.value = false;
  }
  await refresh(!!config);
}
</script>
<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>{{ t('管理后台', 'Administration') }}</h1>
        <p>{{ t('设备、用户与系统运行状态总览', 'Devices, users and system status') }}</p>
      </div>
      <div class="actions"><small class="muted">{{ t('更新于', 'Updated') }} {{ time(data?.updated_at) }}</small><button class="btn" :disabled="busy" @click="refresh()">
        <RefreshCw :class="{ spin: busy }" />
        {{ t('刷新', 'Refresh') }}
      </button></div>
    </header>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <template v-if="data">
      <div class="stats grid grid-cols-2 gap-2.5 min-[561px]:gap-4 min-[961px]:grid-cols-4">
        <a v-for="metric in summary" :key="metric.url" :href="metric.url" class="card">
          <span>{{ metric.name }}<component :is="metric.icon" /></span>
          <strong>{{ metric.value }}</strong>
          <small>{{ metric.note }}</small>
        </a>
      </div>
      <div class="columns">
        <div class="stack">
      <section class="card stack">
        <header class="page-head">
          <h2>{{ t('设备列表', 'Devices') }} <small class="muted">{{ data.devices.length }}</small></h2>
          <label class="search"><Search /><input v-model="search" type="search" :placeholder="t('搜索设备或实例', 'Search devices or profiles')" /></label>
          <a class="btn primary" href="/devices?add=1"><Plus />{{ t('添加设备', 'Add device') }}</a>
        </header>
        <div class="filters">
          <button v-for="(name, key) in filters" :key="key" :aria-pressed="filter === key" @click="filter = key">{{ name }} {{ counts[key] || 0 }}</button>
        </div>
        <div class="table-wrap" v-if="visible.length">
          <table>
            <thead>
              <tr>
                <th>{{ t('设备', 'Device') }}</th>
                <th>ADB</th>
                <th>{{ t('投屏', 'Cast') }}</th>
                <th>{{ t('控制权','Control') }}</th><th>ALAS</th>
                <th>{{ t('上次在线', 'Last seen') }}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr v-for="{device:d, configs:profiles, casting, controller, viewers, url} in visible" :key="d.id">
                <td>
                  <b>{{ d.name || d.public_id }}</b><small class="muted block">{{ d.address }}</small>
                </td>
                <td>
                  <span class="tag" :class="tone(d.adb_state)">
                    {{ deviceStatus({ state: d.enabled ? d.adb_state : 'disabled', online: d.enabled && d.adb_ok }) }}
                  </span>
                </td>
                <td>{{ casting ? t('投屏中', 'Casting') + ' · ' + viewers.length : t('空闲', 'Idle') }}</td>
                <td>{{ controller }}</td>
                <td>
                  <span
                    v-for="c in profiles"
                    :key="c.config"
                    class="tag"
                    :class="tone(c.status)"
                    :title="c.config"
                  >
                    {{ label('status', c.status) }}
                  </span>
                </td>
                <td class="muted">{{ time(d.last_seen_at) }}</td>
                <td>
                  <div class="actions">
                    <a v-if="d.enabled" class="btn primary" :href="url">
                      <MonitorPlay />
                      {{ t('打开', 'Open') }}
                    </a>
                    <button
                      class="btn icon"
                      :aria-label="t('更多操作', 'More actions') + ' · ' + d.name"
                      @click="
                        selected = d;
                        actionError = '';
                      "
                    >
                      <Ellipsis />
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="data.devices.length" class="empty">{{ t('没有匹配的设备', 'No matching devices') }}</div>
        <div v-else class="empty">
          <Smartphone />
          <p>{{ t('接入设备后即可开始投屏', 'Connect a device to start casting') }}</p>
          <a class="btn primary" href="/devices">{{ t('添加设备', 'Add device') }}</a>
        </div>
      </section>
        <section class="card stack" id="viewers">
          <h2>{{ t('在线会话', 'Connected viewers') }} · {{ data.active_sessions.length }}</h2>
          <p v-if="!data.active_sessions.length" class="empty">
            {{ t('当前没有人观看投屏', 'No active viewers') }}
          </p>
          <a
            class="line"
            v-for="v in data.active_sessions"
            :key="v.client_id"
            :href="'/mirror?device=' + encodeURIComponent(v.device_id)"
          >
            <div>
              {{ v.device_name }} · {{ v.username }}
              <small>{{ dateTime(v.connected_at) }}</small>
            </div>
            <span class="tag" :class="{ success: v.has_control }">
              {{ v.has_control ? t('控制中', 'Control') : t('观看中', 'View') }}
            </span>
          </a>
        </section>
        </div>
        <aside class="stack">
          <section class="card stack" id="attention">
            <h2>{{ t('待处理事项', 'Needs attention') }} · {{ data.attention.length }}</h2>
      <div v-if="data.attention.length || logWarning" class="stack">
        <a v-if="logWarning" class="tag danger" href="/logs">{{ t('日志写入异常', 'Log storage problem') }}</a>
        <a v-for="(alert, i) in data.attention" :key="i" class="line notice" :class="tone(alert.severity)" :href="alert.href">
          {{ alerts[alert.kind] }} {{ alert.target }}
          {{ alert.days ? t('剩余 ' + alert.days + ' 天', alert.days + ' days left') : '' }}
          <ArrowUpRight />
        </a>
      </div>
            <p v-else class="muted">{{ attentionNote }}</p>
            <a href="/users">{{ t('用户总数','Users') }} · {{ data.users.length }}</a>
          </section>
        <section class="card stack">
          <header class="page-head">
            <h2>
              {{ t('最近活动', 'Recent activity') }}
            </h2>
            <a href="/logs">
              {{ t('全部日志', 'All logs') }}
              <ArrowUpRight />
            </a>
          </header>
          <button class="line" v-for="entry in data.recent_activities" :key="entry.event_id" @click="audit = entry">
            <div>
              {{ label('action', entry.action) }}
              <small>{{ entry.username }} · {{ relative(entry.ts) }}</small>
            </div>
            <span class="tag" :class="tone(entry.outcome)">{{ label('result', entry.outcome) }}</span>
          </button>
          <p class="empty" v-if="!data.recent_activities.length">{{ t('暂无活动', 'No activity') }}</p>
        </section>
        </aside>
      </div>
    </template>
    <AuditDetail v-if="audit" :item="audit" link @close="audit = undefined" />
    <Dialog v-if="selected" :locked="busy" :title="selected.name || selected.public_id" @close="selected = undefined">
      <div class="stack">
        <div class="actions">
          <button class="btn" :disabled="busy" @click="act(selected, 'toggle')">
            {{ selected.enabled ? t('停用设备', 'Disable device') : t('启用设备', 'Enable device') }}
          </button>
          <button v-if="selected.session?.running" class="btn danger" :disabled="busy" @click="act(selected, 'cast')">
            {{ t('强行关闭投屏', 'Stop casting') }}
          </button>
        </div>
        <div class="page-head">
          <h3>ALAS</h3>
          <a href="/alas">
            {{ t('管理绑定', 'Manage bindings') }}
            <ArrowUpRight />
          </a>
        </div>
        <p v-if="!configs.length" class="muted">{{ t('未绑定 ALAS 配置', 'No ALAS profile linked') }}</p>
        <div v-for="c in configs" :key="c.config" class="page-head">
          <div>{{ c.config }} · {{ label('status', c.status) }}</div>
          <button
            class="btn"
            :class="c.status === 'running' ? 'danger' : 'primary'"
            :disabled="busy || !data?.alas.enabled"
            @click="act(selected, c.status === 'running' ? 'stop' : 'start', c.config)"
          >
            {{ c.status === 'running' ? t('停止', 'Stop') : t('启动', 'Start') }}
          </button>
        </div>
        <p v-if="actionError" role="alert" class="error">{{ actionError }}</p>
      </div>
    </Dialog>
  </div>
</template>
<style scoped>
.stats a {
  position: relative;
  color: var(--text);
  text-decoration: none;
}
.stats a:hover {
  border-color: var(--primary);
}
.stats span,
.line {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--muted);
}
.stats span svg {
  color: var(--primary);
}
.stats span { justify-content: space-between; }
.stats strong { display: block; font-size: 24px; margin: 5px 0; }
.stats small { color: var(--muted); }
.columns { display: grid; grid-template-columns: minmax(0, 1fr) 29%; gap: 16px; }
.stack { gap: 12px; }
.card { padding: 15px; scroll-margin-top: 12px; }
.search { position: relative; margin-left: auto; }
.search svg { position: absolute; left: 9px; top: 9px; width: 15px; }
.search input[type='search'] { padding-left: 31px; min-height: 34px; background: var(--bg); }
.filters { display: flex; gap: 4px; overflow-x: auto; }
.filters button { font-weight: var(--ui-weight); flex: none; padding: 6px 9px; border-radius: 8px; }
.filters [aria-pressed='true'] { background: var(--solid); color: white; }
th, td { padding: 9px 7px; white-space: nowrap; }
@media (max-width: 700px) {
  thead { display: none; }
  tr { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding-block: 10px; border-bottom: 1px solid var(--border); }
  td { padding: 0; border: 0; }
  td:first-child { flex: 1; min-width: 45%; white-space: normal; overflow-wrap: anywhere; }
  td:last-child { order: 1; }
  td:nth-child(n+2):not(:last-child) { order: 2; }
  td:nth-child(2) { min-width: 44%; }
  td:nth-child(6) { margin-left: auto; }
  .filters { flex-wrap: wrap; }
}
td .btn { min-height: 29px; padding: 4px 8px; }
.notice { padding-left: 9px; border-left: 3px solid var(--warning); }
.notice.danger { border-color: var(--danger); }
@media (max-width: 1180px) { .columns { grid-template-columns: minmax(0,1fr); } }
@media (max-width: 600px) { .search { order: 1; width: 100%; } }
.line {
  justify-content: space-between;
  color: inherit;
  text-align: left;
  overflow-wrap: anywhere;
}
.line:hover {
  color: var(--primary);
}
.line small {
  display: block;
  color: var(--muted);
  margin-top: 3px;
}
.line span {
  flex: none;
}
td .actions {
  flex-wrap: nowrap;
  justify-content: flex-end;
}
td .btn {
  white-space: nowrap;
}
.empty p {
  margin: 8px 0 16px;
}
.empty svg {
  width: 32px;
  height: 32px;
}
@media (max-width: 560px) {
  .stats span {
    font-size: var(--ui-meta);
  }
  .stats strong {
    font-size: 22px;
  }
}
</style>

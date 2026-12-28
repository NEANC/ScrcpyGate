<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { Activity, ArrowUpRight, Bot, Ellipsis, MonitorPlay, RefreshCw, Smartphone, UsersRound } from '@lucide/vue';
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
  logging_health: { listener_alive: boolean; dropped_records: number; file_active: boolean; file_configured: boolean };
  attention: { kind: string; target: string; severity: string; href: string; days?: number }[];
  alas: {
    enabled: boolean;
    status: string;
    running_count: number;
    config_count: number;
    bindings: { config_name: string; device_id: string }[];
    config_statuses: { config: string; status: string; device_id: string; task?: string }[];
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
const summary = computed(() => {
  const s = data.value!;
  return [
    {
      name: t('在线设备', 'Online devices'),
      icon: Smartphone,
      value: s.devices.filter((d) => d.adb_ok).length,
      total: s.devices.length,
      url: '/devices',
    },
    { name: t('观看会话', 'Viewers'), icon: MonitorPlay, value: s.active_sessions.length, url: '#viewers' },
    { name: t('用户总数', 'Users'), icon: UsersRound, value: s.users.length, url: '/users' },
    {
      name: t('ALAS 运行中', 'ALAS running'),
      icon: Bot,
      value: s.alas.enabled ? s.alas.running_count : t('未启用', 'Off'),
      total: s.alas.enabled ? s.alas.config_count : undefined,
      url: '/alas',
    },
  ];
});
const alerts = computed<Record<string, string>>(() => ({
  account_expiring: t('账户即将到期', 'Account expiring'),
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
const configs = computed(() => {
  const { bindings, config_statuses } = data.value!.alas;
  const names = new Set(bindings.filter((b) => b.device_id === selected.value?.public_id).map((b) => b.config_name));
  return [...names].map(
    (name) => config_statuses.find((c) => c.config === name) ?? { config: name, status: 'unknown' },
  );
});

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
        <h1>{{ t('仪表盘', 'Overview') }}</h1>
        <p>{{ t('最近更新', 'Last updated') }} · {{ dateTime(data?.updated_at) }}</p>
      </div>
      <button class="btn" :disabled="busy" @click="refresh()">
        <RefreshCw :class="{ spin: busy }" />
        {{ t('刷新', 'Refresh') }}
      </button>
    </header>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <template v-if="data">
      <div class="stats grid grid-cols-2 gap-2.5 min-[561px]:gap-4 min-[961px]:grid-cols-4">
        <a v-for="metric in summary" :key="metric.url" :href="metric.url" class="card">
          <span>
            <component :is="metric.icon" />
            {{ metric.name }}
          </span>
          <strong>
            {{ metric.value }}
            <small v-if="metric.total != null">/ {{ metric.total }}</small>
          </strong>
          <ArrowUpRight />
        </a>
      </div>
      <div v-if="data.attention.length || logWarning" class="toolbar">
        <a v-if="logWarning" class="tag danger" href="/logs">{{ t('日志写入异常', 'Log storage problem') }}</a>
        <a v-for="(alert, i) in data.attention" :key="i" class="tag" :class="tone(alert.severity)" :href="alert.href">
          {{ alerts[alert.kind] }} {{ alert.target }}
          {{ alert.days ? t('剩余 ' + alert.days + ' 天', alert.days + ' days left') : '' }}
          <ArrowUpRight />
        </a>
      </div>
      <section class="card stack">
        <header class="page-head">
          <h2>{{ t('设备状态', 'Devices') }}</h2>
          <a href="/devices">
            {{ t('管理设备', 'Manage devices') }}
            <ArrowUpRight />
          </a>
        </header>
        <div class="table-wrap" v-if="data.devices.length">
          <table>
            <thead>
              <tr>
                <th>{{ t('设备', 'Device') }}</th>
                <th>ADB</th>
                <th>{{ t('投屏', 'Cast') }}</th>
                <th>ALAS</th>
                <th>{{ t('上次在线', 'Last seen') }}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr v-for="d in data.devices" :key="d.id">
                <td>
                  <b>{{ d.name || d.public_id }}</b>
                </td>
                <td>
                  <span class="tag" :class="tone(d.adb_state)">
                    {{ deviceStatus({ state: d.enabled ? d.adb_state : 'disabled', online: d.enabled && d.adb_ok }) }}
                  </span>
                </td>
                <td>{{ d.session?.running ? t('投屏中', 'Casting') : t('空闲', 'Idle') }}</td>
                <td>
                  <span
                    v-for="c in data.alas.config_statuses.filter((x) => x.device_id === d.public_id)"
                    :key="c.config"
                    class="tag"
                    :class="tone(c.status)"
                    :title="c.config"
                  >
                    {{ label('status', c.status) }}
                  </span>
                </td>
                <td class="muted">{{ dateTime(d.last_seen_at) }}</td>
                <td>
                  <div class="actions">
                    <a v-if="d.enabled" class="btn" :href="'/mirror?device=' + encodeURIComponent(d.public_id)">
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
        <div v-else class="empty">
          <Smartphone />
          <p>{{ t('接入设备后即可开始投屏', 'Connect a device to start casting') }}</p>
          <a class="btn primary" href="/devices">{{ t('添加设备', 'Add device') }}</a>
        </div>
      </section>
      <div class="grid items-start gap-4 min-[961px]:grid-cols-2">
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
        <section class="card stack">
          <header class="page-head">
            <h2>
              <Activity />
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
              <small>{{ entry.username }} · {{ dateTime(entry.ts) }}</small>
            </div>
            <span class="tag" :class="tone(entry.outcome)">{{ label('result', entry.outcome) }}</span>
          </button>
          <p class="empty" v-if="!data.recent_activities.length">{{ t('暂无活动', 'No activity') }}</p>
        </section>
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
.stats a > svg {
  position: absolute;
  right: 16px;
  top: 18px;
  color: var(--muted);
}
.stats strong {
  display: block;
  font-size: 28px;
  margin-top: 10px;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
}
.stats small {
  font-weight: 400;
  font-size: 16px;
  color: var(--muted);
}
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
  .stats a > svg {
    display: none;
  }
  .stats span {
    font-size: 12px;
  }
  .stats strong {
    font-size: 22px;
  }
}
</style>

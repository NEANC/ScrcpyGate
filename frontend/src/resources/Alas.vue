<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  Activity,
  Bot,
  CircleCheck,
  EyeOff,
  ExternalLink,
  Link2,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
} from '@lucide/vue';
import { request } from '../api';
import { bindingConflict, configDevice, removeBinding as unlink, saveBinding as writeBinding, type Binding } from './grants';
import { dateTime, errorText, nativeClient, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import AlasEditor from './AlasEditor.vue';
import AlasRelay from './AlasRelay.vue';
import type { RelaySettings } from './AlasRelay.vue';

interface User {
  username: string;
  role: string;
  is_active?: boolean;
  expires_at?: number | null;
  device_ids?: string[] | null;
}
interface Device {
  device_id: string;
  name: string;
  enabled?: boolean;
}
interface ConfigState {
  config: string;
  status: string;
  task?: string;
  error?: string;
  guard_enabled?: boolean;
}
interface Settings {
  relay?: RelaySettings;
  enabled: boolean;
  base_url: string;
  workbench_alas_visible: boolean;
  password_set: boolean;
  password_key?: { valid?: boolean };
  hidden_tasks?: string[];
  hidden_webui_menus?: string[];
}
interface Overview {
  settings: Settings;
  status: {
    connection_state?: string;
    checked_at?: number;
    config_statuses?: ConfigState[];
    remote_configs?: string[];
  };
  users: User[];
  devices: Device[];
  assignments: Binding[];
  bound_configs: string[];
}
const overview = ref<Overview>();
const loading = ref(false);
const error = ref('');
const tab = ref<'users' | 'configs'>('users');
const userSearch = ref('');
const userFilter = ref('all');
const configSearch = ref('');
const selectedUser = ref('');
const selectedConfig = ref('');
const connectionOpen = ref(false);
const bindingOpen = ref(false);
const editingBinding = ref(false);
const menuOpen = ref(false);
const menuReady = ref(false);
const editorOpen = ref(false);
const busy = ref(false);
const connection = ref<Settings & { password: string; clear_password: boolean }>();
const connectionError = ref('');
let connectionRead = 0;
const binding = ref({
  username: '',
  config_name: '',
  device_id: '',
  can_run: true,
  can_edit: true,
  is_default: false,
  grant_view: false,
});
const menuItems = ref<Array<{ id: string; label: string }>>([]);
const userTasks = ref<Array<{ id: string; label: string }>>([]);
const hideTasks = ref<string[]>([]);
const hideWebUI = ref<string[]>([]);
const menuConfig = ref('');
const configNames = computed(() => [
  ...new Set([...(overview.value?.status.remote_configs ?? []), ...(overview.value?.bound_configs ?? []), ...(overview.value?.assignments.map(row => row.config_name) ?? [])]),
]);
const ownership = computed(() => {
  const byUser = new Map<string, Binding[]>();
  const devices = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const row of overview.value?.assignments ?? []) {
    if (row.username) {
      const rows = byUser.get(row.username) ?? [];
      rows.push(row);
      byUser.set(row.username, rows);
    }
    if (!row.device_id) continue;
    const previous = devices.get(row.config_name);
    if (previous && previous !== row.device_id) conflicts.add(row.config_name);
    devices.set(row.config_name, row.device_id);
  }
  return { byUser, conflicts };
});
const users = computed(() => {
  const query = userSearch.value.trim().toLocaleLowerCase();
  return (overview.value?.users ?? []).filter(({ username }) => {
    if (!username.toLocaleLowerCase().includes(query)) return false;
    const rows = ownership.value.byUser.get(username) ?? [];
    if (userFilter.value === 'conflict') return rows.some((row) => ownership.value.conflicts.has(row.config_name));
    if (userFilter.value === 'linked') return rows.length > 0;
    if (userFilter.value === 'unlinked') return !rows.length;
    return true;
  });
});
const configs = computed(() =>
  configNames.value.filter((name) => name.toLocaleLowerCase().includes(configSearch.value.toLocaleLowerCase())),
);
watch(users, (visible) => {
  if (!visible.some((user) => user.username === selectedUser.value)) selectedUser.value = visible[0]?.username ?? '';
});
const selected = computed(() => users.value.find((user) => user.username === selectedUser.value));
const selectedBindings = computed(() => ownership.value.byUser.get(selectedUser.value) ?? []);
const automaticConfigs = computed(() => {
  if (selected.value?.role !== 'admin') return [];
  const bound = new Set(selectedBindings.value.map((row) => row.config_name));
  return configNames.value.filter((name) => !bound.has(name));
});
const configBindings = computed(() => (overview.value?.assignments ?? []).filter(row =>
  row.username && row.config_name.toLowerCase() === selectedConfig.value.toLowerCase(),
));
const currentBinding = computed(() => configDevice(overview.value?.assignments ?? [], selectedConfig.value));
const boundDevice = computed(() => configDevice(overview.value?.assignments ?? [], binding.value.config_name));
const needsView = computed(() => {
  const user = overview.value?.users.find(item => item.username === binding.value.username);
  return user?.role === 'user' && binding.value.device_id && !user.device_ids?.includes(binding.value.device_id);
});
const conflict = computed(() => bindingConflict(
  overview.value?.assignments ?? [], binding.value, editingBinding.value || !binding.value.username,
));
const canSaveBinding = computed(() => {
  const { username, config_name, device_id, grant_view } = binding.value;
  if (busy.value || conflict.value || !config_name || (needsView.value && !grant_view)) return false;
  if (!username) return !!device_id && !(boundDevice.value?.device_only && boundDevice.value.device_id === device_id);
  return !!device_id || !boundDevice.value?.device_only;
});
const states = computed(() => new Map(overview.value?.status.config_statuses?.map((state) => [state.config, state])));
const configState = computed(() => states.value.get(selectedConfig.value));

function userMeta(user: User) {
  const role = user.role === 'admin' ? t('管理员', 'Administrator') : t('普通用户', 'User');
  if (user.is_active === false) return `${role} · ${t('已停用', 'Disabled')}`;
  const expiry = user.expires_at ? new Date(user.expires_at * 1000).toLocaleDateString() : '';
  return `${role} · ${expiry ? t(`到期 ${expiry}`, `Expires ${expiry}`) : t('长期有效', 'No expiry')}`;
}

const stateLabels = computed<Record<string, string>>(() => ({
  connected: t('已连接', 'Connected'),
  password_required: t('需要密码', 'Requires a password'),
  password_invalid: t('密码错误', 'Invalid password'),
  protocol_error: t('协议错误', 'Protocol error'),
  unreachable: t('无法连接', 'Unreachable'),
  stopped: t('已停止', 'Stopped'),
  idle: t('空闲', 'Idle'),
  running: t('运行中', 'Running'),
  unknown: t('未知', 'Unknown'),
}));

function stateLabel(state?: string) {
  return state ? (stateLabels.value[state] ?? state) : stateLabels.value.unknown;
}

// An earlier discovery cannot replace the snapshot returned by a later save.
async function load() {
  const previous = overview.value;
  loading.value = true;
  error.value = '';
  try {
    const data = await request<Overview>('/api/admin/alas', { query: { refresh: '1' }, timeout: 22000 });
    if (previous === overview.value) applyOverview(data);
  } catch (reason) {
    if (previous === overview.value) error.value = errorText(reason);
  } finally {
    loading.value = false;
  }
}

// Keep the current selection whenever it still exists in the refreshed catalogue.
function applyOverview(data: Overview) {
  overview.value = data;
  if (!configNames.value.includes(selectedConfig.value)) selectedConfig.value = configNames.value[0] ?? '';
}

let statusRead = 0,
  menuRead = 0;

// A delayed response must not update the next selection, including A → B → A.
async function refreshConfig() {
  const config = selectedConfig.value,
    snapshot = overview.value;
  if (!config || !snapshot) return;
  const stamp = ++statusRead;
  try {
    const { status } = await request<{ status: ConfigState }>('/api/admin/alas', {
      query: { config, refresh: '1' },
      timeout: 22000,
    });
    if (
      stamp !== statusRead ||
      snapshot !== overview.value ||
      config !== selectedConfig.value ||
      status.config !== config
    )
      return;
    const states = (snapshot.status.config_statuses ??= []);
    const index = states.findIndex((item) => item.config === config);
    if (index >= 0) states[index] = status;
    else states.push(status);
    return status;
  } catch (reason) {
    if (stamp === statusRead && config === selectedConfig.value) error.value = errorText(reason);
  }
}

// Bind the confirmation, status check and action to one configuration.
async function action(op: 'start' | 'stop' | 'restart') {
  const config = selectedConfig.value;
  if (!config || busy.value) return;
  if (
    op !== 'start' &&
    !window.confirm(t(`确定${op === 'stop' ? '停止' : '重启'} ALAS 配置「${config}」？`, `${op} this ALAS config?`))
  )
    return;
  busy.value = true;
  error.value = '';
  try {
    if (op === 'start' && !['stopped', 'idle'].includes(configState.value?.status || '')) {
      const result = await refreshConfig();
      if (!result || selectedConfig.value !== config || !['stopped', 'idle'].includes(result.status)) return;
    }
    const result = await request<{ ok: boolean; error?: string }>('/api/admin/alas/toggle', {
      method: 'POST',
      body: {
        config_name: config,
        device_id: currentBinding.value?.device_id || '',
        action: op,
      },
    });
    if (result.ok === false) throw new Error(result.error || t('ALAS 操作失败', 'ALAS operation failed'));
    if (config === selectedConfig.value) await refreshConfig();
    toast(t('ALAS 操作已完成', 'ALAS action completed'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

// Apply or remove a durable per-instance recovery preference.
async function setGuard(enabled: boolean) {
  if (!selectedConfig.value) return;
  try {
    await request('/api/admin/alas/guard', { method: 'PUT', body: { config: selectedConfig.value, enabled } });
    await refreshConfig();
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// The catalog starts in device-only mode, even when a user was selected in the other tab.
function openBinding(item?: Binding) {
  error.value = '';
  editingBinding.value = !!item;
  binding.value = item
    ? { ...item, grant_view: false }
    : {
        username: tab.value === 'users' ? selectedUser.value : '',
        config_name: selectedConfig.value,
        device_id: '',
        can_run: true,
        can_edit: true,
        is_default: false,
        grant_view: false,
      };
  if (!item) selectBoundDevice();
  bindingOpen.value = true;
}

function selectBoundDevice() {
  binding.value.device_id = boundDevice.value?.device_id ?? '';
  binding.value.grant_view = false;
}

async function saveBinding() {
  if (!canSaveBinding.value) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await writeBinding({ ...binding.value, grant_view: !!needsView.value && binding.value.grant_view });
    if (!result) return;
    bindingOpen.value = false;
    await load();
    toast(t('配置关联已保存', 'Config binding saved'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

async function removeBinding(item: Binding) {
  if (busy.value) return;
  busy.value = true;
  try {
    const result = await unlink(item);
    if (!result) return;
    toast(t('关联已解除', 'Binding removed'), 'success');
    await load();
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

// Read only local settings if the remote WebUI is still being discovered or is unavailable.
async function openConnection() {
  const stamp = ++connectionRead;
  connectionOpen.value = true;
  connectionError.value = '';
  try {
    const { settings } = await request<{ settings: Settings }>('/api/admin/alas', {
      query: { settings: 1 },
    });
    if (stamp === connectionRead) connection.value = { ...settings, password: '', clear_password: false };
  } catch (reason) {
    if (stamp === connectionRead) connectionError.value = errorText(reason);
  }
}

// Discard secrets and late responses when dismissing a connection form.
function closeConnection() {
  ++connectionRead;
  connectionOpen.value = false;
  connection.value = undefined;
}

// Validate and save the ALAS endpoint without exposing a stored password.
async function checkConnection() {
  if (!connection.value || busy.value) return;
  connectionError.value = '';
  busy.value = true;
  try {
    const result = await request<{ state: string; ok: boolean }>('/api/admin/alas/check', {
      method: 'POST',
      body: {
        base_url: connection.value.base_url,
        password: connection.value.clear_password ? '' : connection.value.password || undefined,
      },
    });
    toast(result.ok ? t('ALAS 连接正常', 'ALAS connection is ready') : stateLabel(result.state), 'info');
  } catch (reason) {
    connectionError.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

// Persist connection settings and reload their returned server snapshot.
async function saveConnection() {
  if (!connection.value || busy.value) return;
  connectionError.value = '';
  busy.value = true;
  const body: Record<string, unknown> = {
    enabled: connection.value.enabled,
    workbench_alas_visible: connection.value.workbench_alas_visible,
    base_url: connection.value.base_url,
  };
  if (connection.value.clear_password) body.clear_password = true;
  else if (connection.value.password) body.password = connection.value.password;
  try {
    applyOverview(await request<Overview>('/api/admin/alas', { method: 'PUT', body, timeout: 22000 }));
    error.value = '';
    closeConnection();
    toast(t('ALAS 连接设置已保存', 'ALAS connection settings saved'), 'success');
  } catch (reason) {
    connectionError.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

// Preview a native ALAS menu before changing its gateway visibility policy.
async function openMenu() {
  if (!configNames.value.length) return;
  menuConfig.value = selectedConfig.value || configNames.value[0];
  hideTasks.value = [...(overview.value?.settings.hidden_tasks ?? [])];
  hideWebUI.value = [...(overview.value?.settings.hidden_webui_menus ?? [])];
  menuOpen.value = true;
  await loadMenu();
}

// Read menu IDs from the selected native instance for the two hide lists.
async function loadMenu() {
  if (!menuConfig.value) return;
  const stamp = ++menuRead;
  menuReady.value = false;
  error.value = '';
  menuItems.value = [];
  userTasks.value = [];
  try {
    const data = await request<{
      items: Array<{ id: string; label: string }>;
      user_tasks: Array<{ id: string; label: string }>;
    }>('/api/admin/alas/menu', { query: { config: menuConfig.value }, timeout: 22000 });
    if (stamp !== menuRead) return;
    menuItems.value = data.items ?? [];
    userTasks.value = data.user_tasks ?? [];
    menuReady.value = true;
  } catch (reason) {
    if (stamp === menuRead) error.value = errorText(reason);
  }
}

// Save both native menu visibility lists in one settings update.
async function saveMenu() {
  if (!menuReady.value || busy.value) return;
  busy.value = true;
  try {
    const { settings } = await request<{ settings: Settings }>('/api/admin/alas', {
      method: 'PUT',
      body: { hidden_tasks: hideTasks.value, hidden_webui_menus: hideWebUI.value },
    });
    if (overview.value) Object.assign(overview.value.settings, settings);
    menuOpen.value = false;
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

// Apply the server's explicit ADB-address matching rule to missing admin bindings.
async function autoBind() {
  if (
    !window.confirm(
      t(
        '将按 ALAS 配置中的 ADB 地址匹配设备并补齐管理员关联，继续吗？',
        'Match ALAS configs to devices by ADB address?',
      ),
    )
  )
    return;
  busy.value = true;
  try {
    const result = await request<{ created: unknown[]; skipped: unknown[] }>('/api/admin/alas/auto-bind', {
      method: 'POST',
      body: {},
      timeout: 22000,
    });
    await load();
    toast(
      t(
        `已创建 ${result.created?.length ?? 0} 项关联，跳过 ${result.skipped?.length ?? 0} 项`,
        'Created and skipped bindings',
      ),
      'info',
    );
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

onMounted(load);
onBeforeUnmount(() => {
  ++statusRead;
  ++menuRead;
  overview.value = undefined;
});
</script>

<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h1>{{ t('ALAS 管理', 'ALAS management') }}</h1>
        <p>
          {{ t('管理配置归属、设备关联与运行状态', 'Manage config ownership, device bindings, and runtime state') }}
        </p>
      </div>
      <div class="actions">
        <button class="btn" type="button" :disabled="loading" @click="load">
          <RefreshCw />
          {{ t('刷新', 'Refresh') }}
        </button>
        <a v-if="!nativeClient()" class="btn" href="/api/admin/alas/webui/" target="_blank" rel="noopener noreferrer">
          <ExternalLink />
          {{ t('原生 WebUI', 'Native WebUI') }}
        </a>
        <button
          class="btn"
          type="button"
          :disabled="!overview?.settings.enabled || !configNames.length"
          @click="openMenu"
        >
          <EyeOff />
          {{ t('隐藏菜单', 'Hidden menus') }}
        </button>
        <button class="btn" type="button" @click="openConnection">
          <Settings />
          {{ t('连接设置', 'Connection') }}
        </button>
      </div>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <section v-if="overview" class="status-strip" aria-label="ALAS 状态摘要">
      <div class="connection" :data-state="overview.status.connection_state">
        <span>WebUI</span>
        <strong>
          {{ overview.status.connection_state ? stateLabel(overview.status.connection_state) : t('未检查', 'Unchecked') }}
        </strong>
      </div>
      <div>
        <span>{{ t('服务状态', 'Service') }}</span>
        <strong>{{ overview.settings.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled') }}</strong>
      </div>
      <div>
        <span>{{ t('配置目录', 'Catalog') }}</span>
        <strong>{{ t(`${configNames.length} 个配置`, `${configNames.length} configs`) }}</strong>
      </div>
      <button
        type="button"
        :disabled="!ownership.conflicts.size"
        @click="
          tab = 'users';
          userSearch = '';
          userFilter = 'conflict';
        "
      >
        <span>{{ t('需要处理', 'Needs attention') }}</span>
        <strong>{{ t(`${ownership.conflicts.size} 个归属冲突`, `${ownership.conflicts.size} conflicts`) }}</strong>
      </button>
      <div>
        <span>{{ t('最近同步', 'Last sync') }}</span>
        <strong>{{ dateTime(overview.status.checked_at) }}</strong>
      </div>
    </section>
    <nav class="tabs" aria-label="ALAS 管理视图">
      <button :aria-pressed="tab === 'users'" @click="tab = 'users'">
        {{ t('用户与归属', 'Users and bindings') }}
        <b>{{ overview?.users.length ?? 0 }}</b>
      </button>
      <button :aria-pressed="tab === 'configs'" @click="tab = 'configs'">
        {{ t('配置目录', 'Config catalog') }}
        <b>{{ configNames.length }}</b>
      </button>
    </nav>
    <section v-if="tab === 'users'" class="workspace">
      <aside class="master">
        <header>
          <div>
            <h2>{{ t('用户', 'Users') }}</h2>
            <p>
              {{ users.length }} {{ t('个账户', 'accounts') }} ·
              {{ overview?.assignments.filter(row => row.username).length ?? 0 }} {{ t('个关联', 'bindings') }}
            </p>
          </div>
        </header>
        <label class="search">
          <Search />
          <input v-model="userSearch" type="search" :placeholder="t('搜索用户名', 'Search users')" />
        </label>
        <select v-model="userFilter" :aria-label="t('关联状态', 'Binding status')">
          <option value="all">{{ t('全部用户', 'All users') }}</option>
          <option value="linked">{{ t('已关联', 'Linked') }}</option>
          <option value="unlinked">{{ t('未关联', 'Unlinked') }}</option>
          <option value="conflict">{{ t('归属冲突', 'Conflicts') }}</option>
        </select>
        <div class="list">
          <button
            v-for="user in users"
            :key="user.username"
            type="button"
            :aria-pressed="selectedUser === user.username"
            @click="selectedUser = user.username"
          >
            <span class="avatar" aria-hidden="true">{{ user.username.charAt(0).toUpperCase() }}</span>
            <span>
              <strong>{{ user.username }}</strong>
              <small>{{ userMeta(user) }}</small>
            </span>
            <small v-if="ownership.byUser.has(user.username)">
              {{ ownership.byUser.get(user.username)?.length }} {{ t('个配置', 'configs') }}
            </small>
            <small v-else>{{ t('未关联', 'Unlinked') }}</small>
          </button>
          <p v-if="!users.length" class="empty">{{ t('没有匹配用户', 'No matching users') }}</p>
        </div>
      </aside>
      <section class="detail">
        <header class="detail-head">
          <div class="avatar" aria-hidden="true">{{ selectedUser.charAt(0).toUpperCase() }}</div>
          <div>
            <h2>{{ selectedUser || t('请选择用户', 'Select a user') }}</h2>
            <p v-if="selected">{{ userMeta(selected) }} · {{ selectedBindings.length }} {{ t('个配置', 'configs') }}</p>
          </div>
          <button
            v-if="selected && selected.role !== 'admin'"
            class="btn primary"
            type="button"
            @click="openBinding()"
          >
            <Link2 />
            {{ t('新增关联', 'Add binding') }}
          </button>
        </header>
        <div v-if="selected?.role === 'admin'" class="note">
          <CircleCheck />
          {{
            t(
              '管理员自动获得全部 ALAS 配置权限，无需单独建立配置关联',
              'Administrators have access to all ALAS configs without individual bindings.',
            )
          }}
        </div>
        <div v-if="selected" class="binding-list">
          <header>
            <h3>{{ t('配置关联', 'Config bindings') }}</h3>
            <span>
              {{ selectedBindings.length }} {{ t('个已绑定', 'bound') }}
              <template v-if="selected.role === 'admin'">
                · {{ automaticConfigs.length }} {{ t('个自动授权', 'automatic') }}
              </template>
            </span>
          </header>
          <article v-for="item in selectedBindings" :key="item.config_name" class="binding-card">
            <div>
              <strong>{{ item.config_name }}</strong>
              <small>
                {{
                  item.device_name ||
                  overview?.devices.find((device) => device.device_id === item.device_id)?.name ||
                  t('设备未绑定', 'No device bound')
                }}
              </small>
            </div>
            <div>
              <strong>{{ stateLabel(states.get(item.config_name)?.status) }}</strong>
              <small>{{ t('运行状态', 'Runtime state') }}</small>
            </div>
            <div class="permission-chips">
              <span v-if="ownership.conflicts.has(item.config_name)" class="error">{{ t('归属冲突', 'Conflict') }}</span>
              <span v-if="item.is_default">{{ t('默认', 'Default') }}</span>
              <span v-if="selected.role === 'admin'">{{ t('管理员权限', 'Administrator') }}</span>
              <template v-else>
                <span v-if="item.can_run">{{ t('可运行', 'Can run') }}</span>
                <span v-if="item.can_edit">{{ t('可编辑', 'Can edit') }}</span>
                <span v-if="!item.can_run && !item.can_edit">{{ t('只读', 'Read only') }}</span>
              </template>
            </div>
            <footer v-if="selected.role !== 'admin'">
              <button class="btn" type="button" @click="openBinding(item)">
                {{ t('编辑关联', 'Edit binding') }}
              </button>
              <button class="btn danger" type="button" @click="removeBinding(item)">
                {{ t('解除关联', 'Remove') }}
              </button>
            </footer>
          </article>
          <article v-for="name in automaticConfigs" :key="name" class="binding-card">
            <div>
              <strong>{{ name }}</strong>
              <small>{{ t('自动授权 · 无需关联', 'Automatic · No binding needed') }}</small>
            </div>
            <div>
              <strong>{{ stateLabel(states.get(name)?.status) }}</strong>
              <small>{{ t('运行状态', 'Runtime state') }}</small>
            </div>
            <div class="permission-chips"><span>{{ t('管理员权限', 'Administrator') }}</span></div>
          </article>
          <p v-if="!selectedBindings.length && !automaticConfigs.length" class="empty">
            {{ t('该用户暂无 ALAS 配置关联', 'This user has no ALAS bindings') }}
          </p>
        </div>
      </section>
    </section>
    <section v-else class="workspace">
      <aside class="master">
        <header>
          <div>
            <h2>{{ t('配置目录', 'Config catalog') }}</h2>
            <p>{{ t('ALAS 配置与归属记录', 'ALAS configs and bindings') }}</p>
          </div>
          <button
            class="btn icon"
            type="button"
            :disabled="busy"
            :aria-label="t('按 ADB 地址自动匹配', 'Match by ADB address')"
            :title="t('按 ADB 地址自动匹配', 'Match by ADB address')"
            @click="autoBind"
          >
            <Activity />
          </button>
        </header>
        <label class="search">
          <Search />
          <input v-model="configSearch" type="search" :placeholder="t('搜索配置名称', 'Search configs')" />
        </label>
        <div class="list">
          <button
            v-for="name in configs"
            :key="name"
            type="button"
            :aria-pressed="selectedConfig === name"
            @click="
              selectedConfig = name;
              refreshConfig();
            "
          >
            <span class="avatar"><Bot /></span>
            <span>
              <strong>{{ name }}</strong>
              <small>
                {{
                  overview?.status.remote_configs?.includes(name)
                    ? t('在线目录', 'Remote catalog')
                    : t('仅保留关联', 'Binding retained')
                }}
              </small>
            </span>
            <small>{{ overview?.assignments.filter((row) => row.config_name === name).length ?? 0 }}</small>
          </button>
          <p v-if="!configs.length" class="empty">
            {{ t('ALAS 配置目录为空', 'ALAS config catalog is empty') }}
          </p>
        </div>
      </aside>
      <section class="detail">
        <header class="detail-head">
          <div class="avatar bot"><Bot /></div>
          <div>
            <h2>{{ selectedConfig || t('请选择配置', 'Select a config') }}</h2>
            <p>
              {{ configBindings.map(row => row.username).join(', ') || t('未关联用户', 'No user binding') }} ·
              {{
                currentBinding?.device_name ||
                overview?.devices.find((device) => device.device_id === currentBinding?.device_id)?.name ||
                t('设备未绑定', 'No device bound')
              }}
            </p>
          </div>
          <button
            class="btn"
            type="button"
            :disabled="!selectedConfig || !overview?.settings.enabled"
            @click="editorOpen = true"
          >
            {{ t('ALAS 配置字段', 'ALAS fields') }}
          </button>
        </header>
        <div class="config-facts">
          <div>
            <span>{{ t('运行状态', 'Runtime state') }}</span>
            <strong>{{ stateLabel(configState?.status) }}</strong>
          </div>
          <div>
            <span>{{ t('默认配置', 'Default config') }}</span>
            <strong>{{ configBindings.filter(row => row.is_default).map(row => row.username).join(', ') || '—' }}</strong>
          </div>
          <div>
            <span>{{ t('编辑权限', 'Edit access') }}</span>
            <strong>{{ configBindings.filter(row => row.can_edit).map(row => row.username).join(', ') || t('未授权', 'Not granted') }}</strong>
          </div>
          <div>
            <span>{{ t('运行权限', 'Run access') }}</span>
            <strong>
              {{ configBindings.filter(row => row.can_run).map(row => row.username).join(', ') || t('未授权', 'Not granted') }}
            </strong>
          </div>
          <div>
            <span>{{ t('当前任务', 'Current task') }}</span>
            <strong>{{ configState?.task || '—' }}</strong>
          </div>
          <div>
            <span>{{ t('最近错误', 'Last error') }}</span>
            <strong>{{ configState?.error || t('无错误', 'No error') }}</strong>
          </div>
        </div>
        <div class="config-actions">
          <button class="btn" type="button" :disabled="!selectedConfig" @click="refreshConfig">
            <RefreshCw />
            {{ t('刷新状态', 'Refresh state') }}
          </button>
          <button
            class="btn"
            type="button"
            :disabled="!selectedConfig || !overview?.settings.enabled"
            @click="setGuard(!configState?.guard_enabled)"
          >
            <ShieldCheck />
            {{
              configState?.guard_enabled ? t('关闭异常恢复', 'Disable recovery') : t('开启异常恢复', 'Enable recovery')
            }}
          </button>
          <button class="btn" type="button" :disabled="busy || !selectedConfig" @click="openBinding()">
            <Link2 />
            {{ t('绑定设备或分配用户', 'Link device or assign user') }}
          </button>
          <button v-if="currentBinding?.device_only" class="btn danger" type="button" :disabled="busy" @click="removeBinding(currentBinding)">
            {{ t('解除设备关联', 'Unlink device') }}
          </button>
          <button
            class="btn"
            type="button"
            :disabled="busy || !selectedConfig || !overview?.settings.enabled"
            @click="action('restart')"
          >
            {{ t('重启配置', 'Restart config') }}
          </button>
          <button
            class="btn primary"
            type="button"
            data-action="start"
            :disabled="busy || !selectedConfig || !overview?.settings.enabled"
            @click="action(configState?.status === 'running' ? 'stop' : 'start')"
          >
            {{ configState?.status === 'running' ? t('停止配置', 'Stop config') : t('启动配置', 'Start config') }}
          </button>
        </div>
      </section>
    </section>
    <Dialog v-if="editorOpen" :title="t('ALAS 原生配置字段', 'Native ALAS fields')" wide @close="editorOpen = false">
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <AlasEditor v-if="selectedConfig" :config="selectedConfig" :device-id="currentBinding?.device_id || undefined" />
      <template #footer>
        <button class="btn" @click="editorOpen = false">{{ t('关闭', 'Close') }}</button>
      </template>
    </Dialog>
    <Dialog
      v-if="connectionOpen"
      :title="t('ALAS 连接设置', 'ALAS connection settings')"
      :locked="busy"
      @close="closeConnection"
    >
      <p v-if="connectionError" role="alert" class="error mb-2">{{ connectionError }}</p>
      <p v-else-if="!connection" role="status">{{ t('正在读取连接设置…', 'Loading connection settings…') }}</p>
      <div v-if="connection" class="stack resource-fields">
        <label class="check">
          <input v-model="connection.enabled" type="checkbox" />
          {{ t('启用 ALAS 服务', 'Enable ALAS service') }}
        </label>
        <label class="check">
          <input v-model="connection.workbench_alas_visible" type="checkbox" />
          {{ t('在工作台显示 ALAS', 'Show ALAS in workbench') }}
        </label>
        <label>
          {{ t('WebUI 地址', 'WebUI address') }}
          <input v-model="connection.base_url" type="url" placeholder="http://alas:22267" />
        </label>
        <label>
          {{ t('WebUI 密码（留空保留）', 'WebUI password (blank keeps saved password)') }}
          <input
            v-model="connection.password"
            :disabled="connection.clear_password"
            type="password"
            autocomplete="new-password"
          />
        </label>
        <label v-if="connection.password_set" class="check">
          <input v-model="connection.clear_password" type="checkbox" />
          {{ t('清除已保存的密码', 'Clear saved password') }}
        </label>
        <AlasRelay
          v-if="connection.relay && connection.enabled"
          :initial="connection.relay"
          :disabled="busy"
          @saved="connection.relay = $event"
        />
        <p v-if="connection.password_key?.valid === false" class="error">
          {{ t('无法使用加密密钥，请检查数据卷或密钥配置。', 'Encryption key is unavailable.') }}
        </p>
      </div>
      <template #footer>
        <button v-if="!connection && connectionError" class="btn" @click="openConnection">{{ t('重试', 'Retry') }}</button>
        <button v-if="connection" class="btn" :disabled="busy" @click="checkConnection">
          {{ t('检查连接', 'Check connection') }}
        </button>
        <button class="btn" :disabled="busy" @click="closeConnection">{{ t('取消', 'Cancel') }}</button>
        <button v-if="connection" class="btn primary" :disabled="busy" @click="saveConnection">{{ t('保存', 'Save') }}</button>
      </template>
    </Dialog>
    <Dialog v-if="bindingOpen" :locked="busy" :title="t('配置关联', 'Config binding')" @close="bindingOpen = false">
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <fieldset class="stack resource-fields" :disabled="busy">
        <label>
          {{ editingBinding ? t('用户', 'User') : t('用户（可选）', 'User (optional)') }}
          <select v-model="binding.username" :disabled="editingBinding" @change="binding.grant_view = false">
            <option v-if="!editingBinding" value="">{{ t('仅关联设备，不分配用户', 'Device only, no user grant') }}</option>
            <option
              v-for="user in overview?.users.filter((item) => item.role !== 'admin' || editingBinding) ?? []"
              :key="user.username"
              :value="user.username"
            >
              {{ user.username }}
            </option>
          </select>
        </label>
        <label>
          {{ t('设备', 'Device') }}
          <select v-model="binding.device_id" @change="binding.grant_view = false">
            <option v-if="binding.username && !boundDevice?.device_only" value="">{{ t('不绑定设备', 'No device') }}</option>
            <option v-else disabled value="">{{ t('请选择设备', 'Select a device') }}</option>
            <option v-for="device in overview?.devices ?? []" :key="device.device_id" :value="device.device_id">
              {{ device.name }}
            </option>
          </select>
        </label>
        <label>
          {{ t('ALAS 配置', 'ALAS config') }}
          <select v-model="binding.config_name" :disabled="editingBinding" @change="selectBoundDevice">
            <option v-for="name in configNames" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>
        <p v-if="!binding.username" class="muted">
          {{ t('仅保存设备关联，不授予用户权限。之后可在这里选择用户。', 'Linking a device grants no user access. You can select a user here later.') }}
        </p>
        <template v-else>
          <label class="check">
            <input v-model="binding.can_run" type="checkbox" />
            {{ t('允许运行', 'Allow run') }}
          </label>
          <label class="check">
            <input v-model="binding.can_edit" type="checkbox" />
            {{ t('允许编辑', 'Allow edit') }}
          </label>
          <label class="check">
            <input v-model="binding.is_default" type="checkbox" />
            {{ t('设为默认配置', 'Set as default') }}
          </label>
          <label v-if="needsView" class="check">
            <input v-model="binding.grant_view" type="checkbox" />
            {{ t('同时授予设备观看权限', 'Also grant device view access') }}
          </label>
        </template>
        <p v-if="conflict" class="error">
          {{ conflict.username === binding.username ? t('已有此关联，请使用编辑关联。', 'This binding exists. Edit it instead.') : t('共享配置必须关联同一台设备。', 'Shared configs must use the same device.') }}
        </p>
      </fieldset>
      <template #footer>
        <button class="btn" :disabled="busy" @click="bindingOpen = false">{{ t('取消', 'Cancel') }}</button>
        <button
          class="btn primary"
          :disabled="!canSaveBinding"
          @click="saveBinding()"
        >
          {{ t('保存关联', 'Save binding') }}
        </button>
      </template>
    </Dialog>
    <Dialog v-if="menuOpen" :title="t('隐藏 ALAS 菜单', 'Hide ALAS menus')" wide @close="menuOpen = false">
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <label>
        {{ t('读取菜单的配置', 'Read menu from config') }}
        <select v-model="menuConfig" :disabled="busy" @change="loadMenu">
          <option v-for="name in configNames" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <p class="muted">
        {{
          t(
            '隐藏任务会限制普通用户的查看和编辑。原生 WebUI 菜单在刷新后隐藏。',
            'Hidden tasks restrict user access. Native WebUI menu changes apply after refresh.',
          )
        }}
      </p>
      <div class="menu-columns">
        <section>
          <h3>{{ t('普通用户任务', 'User tasks') }}</h3>
          <label v-for="item in userTasks" :key="item.id" class="check">
            <input v-model="hideTasks" type="checkbox" :value="item.id" />
            {{ item.label }}
          </label>
        </section>
        <section>
          <h3>{{ t('原生 WebUI 菜单', 'Native WebUI menus') }}</h3>
          <label v-for="item in menuItems" :key="item.id" class="check">
            <input v-model="hideWebUI" type="checkbox" :value="item.id" />
            {{ item.label }}
          </label>
        </section>
      </div>
      <template #footer>
        <button class="btn" @click="menuOpen = false">{{ t('取消', 'Cancel') }}</button>
        <button class="btn primary" :disabled="!menuReady || busy" @click="saveMenu">
          {{ t('保存', 'Save') }}
        </button>
      </template>
    </Dialog>
  </section>
</template>

<style scoped>
.status-strip {
  display: grid;
  grid-template-columns: 1.35fr 1fr 1fr 1fr 1.3fr;
  gap: 8px;
}
.status-strip > * {
  display: grid;
  align-content: center;
  gap: 2px;
  min-width: 0;
  min-height: 64px;
  padding: 10px 14px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  text-align: left;
  overflow-wrap: anywhere;
}
.status-strip button:disabled {
  opacity: 1;
  cursor: default;
}
.status-strip button:enabled strong {
  color: var(--danger);
}
.status-strip span,
.master p,
.detail-head p,
.binding-list header span,
.binding-card small,
.config-facts span {
  color: var(--muted);
  font-size: var(--ui-meta);
}
.status-strip strong,
.binding-card strong,
.config-facts strong {
  font-size: var(--ui-font);
  font-weight: var(--ui-weight);
}
.connection {
  position: relative;
  padding-left: 33px;
}
.connection::before {
  content: '';
  position: absolute;
  left: 14px;
  top: calc(50% - 4px);
  width: 9px;
  height: 9px;
  border-radius: 50%;
  color: var(--muted);
  background: currentColor;
  box-shadow: 0 0 0 4px color-mix(in srgb, currentColor 10%, transparent);
}
.connection[data-state]::before {
  color: var(--danger);
}
.connection[data-state='connected']::before {
  color: var(--success, #13804a);
}
.tabs button,
.master header,
.detail-head,
.binding-list header,
.binding-card footer,
.permission-chips,
.config-actions,
.note,
.check {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tabs b,
.permission-chips span {
  padding: 2px 7px;
  border-radius: 99px;
  background: var(--hover);
  font-size: var(--ui-meta);
  font-weight: var(--ui-weight);
}
.tabs button[aria-pressed='true'] b,
.permission-chips span:not(.error),
.avatar.bot {
  background: var(--soft);
  color: var(--primary);
}
.workspace {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  min-height: 430px;
  overflow: hidden;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 16px;
}
.master {
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: color-mix(in srgb, var(--text) 3%, var(--panel));
  border-right: 1px solid var(--border);
}
.master header,
.binding-list header {
  justify-content: space-between;
}
.master header {
  padding: 13px 16px;
  min-height: 68px;
}
.master p,
.detail-head p,
.binding-card small {
  display: block;
  margin-top: 3px;
}
.search {
  position: relative;
  margin: 10px 12px 12px;
}
.search svg {
  position: absolute;
  left: 13px;
  top: calc(50% - 7.5px);
  width: 15px;
  height: 15px;
  color: var(--muted);
  pointer-events: none;
}
.search input[type='search'] {
  padding-left: 37px;
  min-height: 38px;
  background: var(--hover);
}
.master select {
  align-self: flex-start;
  width: auto;
  min-height: 44px;
  background-color: var(--hover);
  margin: 0 12px 12px;
}
.list {
  padding: 0 8px 12px;
  max-height: 60vh;
  overflow: auto;
}
.list button {
  display: grid;
  grid-template-columns: 38px minmax(0, 1fr) auto;
  align-items: center;
  width: 100%;
  min-height: 60px;
  gap: 10px;
  padding: 10px 11px;
  border-radius: 12px;
  text-align: left;
}
.list button:hover {
  background: var(--hover);
}
.list button[aria-pressed='true'] {
  background: color-mix(in srgb, var(--primary) 10%, transparent);
}
.list strong,
.list small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.list small {
  color: var(--muted);
  font-size: var(--ui-meta);
}
.avatar {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: var(--hover);
  color: var(--muted);
  font-weight: 700;
}
.list button[aria-pressed='true'] .avatar {
  background: var(--solid);
  color: white;
}
.avatar svg {
  width: 18px;
}
.detail {
  min-width: 0;
  padding: 0 24px 24px;
  overflow-wrap: anywhere;
  container-type: inline-size;
}
.detail-head {
  min-height: 80px;
  gap: 12px;
  padding: 12px 0;
  flex-wrap: wrap;
}
.detail-head .avatar {
  width: 42px;
  height: 42px;
  font-size: 16px;
}
.detail-head > div + div {
  flex: 1 1 120px;
}
.detail-head h2 {
  font-size: 18px;
}
.note {
  margin-top: 14px;
  padding: 14px 16px;
  gap: 12px;
  border-radius: 14px;
  color: var(--success, #13804a);
  background: color-mix(in srgb, #34c759 11%, var(--panel));
  font-size: var(--ui-font);
}
.note svg {
  flex: none;
  width: 16px;
  height: 16px;
}
.binding-list header {
  margin: 20px 0 10px;
  flex-wrap: wrap;
}
.binding-list h3 {
  font-size: var(--ui-font);
}
.binding-card {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, .9fr) minmax(0, .9fr) minmax(0, 1.3fr);
  align-items: center;
  gap: 12px;
  min-height: 68px;
  border-top: 1px solid var(--border);
  padding: 10px 0;
}
.permission-chips,
.binding-card footer,
.config-actions {
  flex-wrap: wrap;
  gap: 6px;
}
.binding-card footer,
.config-actions {
  justify-content: flex-end;
}
.binding-card .btn {
  font-size: var(--ui-meta);
  padding: 5px 8px;
  min-height: 32px;
}
.config-facts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--border);
  overflow: hidden;
  margin: 16px 0;
}
.config-facts > div {
  display: grid;
  align-content: start;
  gap: 7px;
  min-height: 78px;
  padding: 14px;
  background: var(--panel);
}
@container (max-width: 640px) {
  .binding-card,
  .config-facts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.menu-columns {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}
.menu-columns section {
  display: grid;
  align-content: start;
  gap: 8px;
  max-height: 42vh;
  overflow: auto;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
}
.menu-columns h3 {
  margin: 0 0 4px;
  font-size: var(--ui-font);
}
.resource-fields label:not(.check) {
  display: grid;
  gap: 6px;
}
@media (max-width: 980px) {
  .status-strip {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .status-strip > :last-child {
    grid-column: span 2;
  }
  .workspace {
    grid-template-columns: 260px minmax(0, 1fr);
  }
}
@media (max-width: 740px) {
  .status-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .workspace,
  .menu-columns {
    grid-template-columns: minmax(0, 1fr);
  }
  .master {
    max-height: 380px;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .detail {
    padding: 0 14px 16px;
  }
  .menu-columns section {
    max-height: 32vh;
  }
}
</style>

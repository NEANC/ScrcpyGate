<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  Activity,
  Bot,
  EyeOff,
  ExternalLink,
  Link2,
  Play,
  RefreshCw,
  Settings,
  ShieldCheck,
  Square,
  UserRound,
} from '@lucide/vue';
import { ApiError, request } from '../api';
import { errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import AlasEditor from './AlasEditor.vue';

interface User {
  username: string;
  role: string;
  is_active?: boolean;
  expires_at?: number | null;
}
interface Device {
  device_id: string;
  name: string;
  enabled?: boolean;
}
interface Binding {
  username: string;
  config_name: string;
  device_id: string;
  device_name?: string;
  can_run: boolean;
  can_edit: boolean;
  is_default: boolean;
  updated_at?: number;
}
interface ConfigState {
  config: string;
  status: string;
  task?: string;
  error?: string;
  guard_enabled?: boolean;
}
interface Settings {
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
const configSearch = ref('');
const selectedUser = ref('');
const selectedConfig = ref('');
const connectionOpen = ref(false);
const bindingOpen = ref(false);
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
  ...new Set([...(overview.value?.status.remote_configs ?? []), ...(overview.value?.bound_configs ?? [])]),
]);
const users = computed(() =>
  (overview.value?.users ?? []).filter((user) =>
    user.username.toLocaleLowerCase().includes(userSearch.value.toLocaleLowerCase()),
  ),
);
const configs = computed(() =>
  configNames.value.filter((name) => name.toLocaleLowerCase().includes(configSearch.value.toLocaleLowerCase())),
);
const selected = computed(() => overview.value?.users.find((user) => user.username === selectedUser.value));
const selectedBindings = computed(() =>
  (overview.value?.assignments ?? []).filter((row) => row.username === selectedUser.value),
);
const currentBinding = computed(() =>
  overview.value?.assignments.find((row) => row.config_name === selectedConfig.value),
);
const configState = computed(() =>
  overview.value?.status.config_statuses?.find((item) => item.config === selectedConfig.value),
);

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
  if (!data.users.some((user) => user.username === selectedUser.value)) selectedUser.value = data.users[0]?.username ?? '';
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

// Start a new binding form from the chosen user and config row.
function openBinding(item?: Binding) {
  binding.value = item
    ? { ...item, grant_view: false }
    : {
        username: selectedUser.value,
        config_name: selectedConfig.value,
        device_id: '',
        can_run: true,
        can_edit: true,
        is_default: false,
        grant_view: false,
      };
  bindingOpen.value = true;
}

// Save a grant and repeat only an explicitly confirmed binding move.
async function saveBinding(confirmMove = false) {
  busy.value = true;
  try {
    await request('/api/admin/alas/permissions', {
      method: 'PUT',
      body: {
        username: binding.value.username,
        config_name: binding.value.config_name,
        device_id: binding.value.device_id || null,
        can_run: binding.value.can_run,
        can_edit: binding.value.can_edit,
        is_default: binding.value.is_default,
        grant_view: binding.value.grant_view,
        confirm_move: confirmMove,
      },
    });
    bindingOpen.value = false;
    await load();
    toast(t('配置关联已保存', 'Config binding saved'), 'success');
  } catch (reason) {
    const detail =
      reason instanceof ApiError
        ? (reason.payload.detail as { code?: string; message?: string; device_id?: string } | undefined)
        : undefined;
    if (
      !confirmMove &&
      reason instanceof ApiError &&
      reason.status === 409 &&
      detail?.code === 'alas_binding_move_confirm'
    ) {
      if (
        window.confirm(
          t(
            `「${binding.value.config_name}」已绑定其他设备，确认移动关联？`,
            'This config is bound to another device. Move the binding?',
          ),
        )
      )
        return await saveBinding(true);
    }
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}

// Remove one user's binding through the same permission endpoint.
async function removeBinding(item: Binding) {
  if (!window.confirm(t(`确定解除「${item.config_name}」与 ${item.username} 的关联？`, 'Remove this config binding?')))
    return;
  try {
    await request('/api/admin/alas/permissions', {
      method: 'PUT',
      body: { username: item.username, config_name: item.config_name, enabled: false },
    });
    await load();
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Read only local settings if the remote WebUI is still being discovered or is unavailable.
async function openConnection() {
  const stamp = ++connectionRead;
  connectionOpen.value = true;
  connectionError.value = '';
  try {
    const { settings } = overview.value ?? await request<{ settings: Settings }>('/api/admin/alas', {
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
    toast(result.ok ? t('ALAS 连接正常', 'ALAS connection is ready') : result.state, 'info');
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
        <a class="btn" href="/api/admin/alas/webui/" target="_blank" rel="noopener noreferrer">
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
      <div>
        <span>{{ t('WebUI', 'WebUI') }}</span>
        <strong>{{ overview.status.connection_state || t('未检查', 'Unchecked') }}</strong>
      </div>
      <div>
        <span>{{ t('服务', 'Service') }}</span>
        <strong>{{ overview.settings.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled') }}</strong>
      </div>
      <div>
        <span>{{ t('配置', 'Configs') }}</span>
        <strong>{{ configNames.length }}</strong>
      </div>
      <div>
        <span>{{ t('关联', 'Bindings') }}</span>
        <strong>{{ overview.assignments.length }}</strong>
      </div>
      <div>
        <span>{{ t('最近检查', 'Last check') }}</span>
        <strong>
          {{ overview.status.checked_at ? new Date(overview.status.checked_at * 1000).toLocaleString() : '—' }}
        </strong>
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
          <h2>{{ t('用户', 'Users') }}</h2>
          <span>{{ users.length }}</span>
        </header>
        <label class="search">
          <UserRound />
          <input v-model="userSearch" type="search" :placeholder="t('搜索用户名', 'Search users')" />
        </label>
        <div class="list">
          <button
            v-for="user in users"
            :key="user.username"
            type="button"
            :aria-pressed="selectedUser === user.username"
            @click="selectedUser = user.username"
          >
            <UserRound />
            <span>
              <strong>{{ user.username }}</strong>
              <small>
                {{ user.role === 'admin' ? t('管理员', 'Administrator') : t('普通用户', 'User') }}
              </small>
            </span>
            <small>
              {{ overview?.assignments.filter((row) => row.username === user.username).length ?? 0 }}
            </small>
          </button>
          <p v-if="!users.length" class="empty">{{ t('没有匹配用户', 'No matching users') }}</p>
        </div>
      </aside>
      <section class="detail">
        <header class="detail-head">
          <div class="avatar"><UserRound /></div>
          <div>
            <h2>{{ selectedUser || t('请选择用户', 'Select a user') }}</h2>
            <p>
              {{
                selected?.role === 'admin'
                  ? t('管理员自动拥有全部 ALAS 权限', 'Administrators have access to all ALAS configs')
                  : t('配置绑定与运行权限', 'Config bindings and runtime access')
              }}
            </p>
          </div>
          <button
            class="btn primary"
            type="button"
            :disabled="!selected || selected?.role === 'admin'"
            @click="openBinding()"
          >
            <Link2 />
            {{ t('新增关联', 'Add binding') }}
          </button>
        </header>
        <div v-if="selected?.role === 'admin'" class="note">
          {{ t('管理员无需单独建立 ALAS 配置关联。', 'Administrators do not need individual ALAS bindings.') }}
        </div>
        <div v-else class="binding-list">
          <article v-for="item in selectedBindings" :key="item.config_name" class="binding-card">
            <div class="binding-main">
              <Bot />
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
              <span class="badge">{{ item.is_default ? t('默认', 'Default') : '' }}</span>
            </div>
            <div class="permission-chips">
              <span>{{ item.can_run ? t('可运行', 'Can run') : t('只读', 'Read only') }}</span>
              <span v-if="item.can_edit">{{ t('可编辑', 'Can edit') }}</span>
            </div>
            <footer>
              <button class="btn" type="button" @click="openBinding(item)">
                {{ t('编辑关联', 'Edit binding') }}
              </button>
              <button class="btn danger" type="button" @click="removeBinding(item)">
                {{ t('解除关联', 'Remove') }}
              </button>
            </footer>
          </article>
          <p v-if="!selectedBindings.length" class="empty">
            {{ t('该用户暂无 ALAS 配置关联', 'This user has no ALAS bindings') }}
          </p>
        </div>
      </section>
    </section>
    <section v-else class="workspace">
      <aside class="master">
        <header>
          <h2>{{ t('配置目录', 'Config catalog') }}</h2>
          <button
            class="icon-btn"
            type="button"
            :disabled="busy"
            :aria-label="t('按 ADB 地址自动匹配', 'Match by ADB address')"
            @click="autoBind"
          >
            <Activity />
          </button>
        </header>
        <label class="search">
          <Bot />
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
            <Bot />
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
              {{ currentBinding?.username || t('未关联用户', 'No user binding') }} ·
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
            <strong>{{ configState?.status || t('未知', 'Unknown') }}</strong>
          </div>
          <div>
            <span>{{ t('当前任务', 'Current task') }}</span>
            <strong>{{ configState?.task || '—' }}</strong>
          </div>
          <div>
            <span>{{ t('运行权限', 'Run access') }}</span>
            <strong>
              {{ currentBinding?.can_run ? t('已授权', 'Granted') : t('未授权', 'Not granted') }}
            </strong>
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
          <button v-if="!currentBinding" class="btn" type="button" @click="openBinding()">
            <Link2 />
            {{ t('分配配置', 'Assign config') }}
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
    <Dialog v-if="bindingOpen" :title="t('配置关联', 'Config binding')" @close="bindingOpen = false">
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <div class="stack resource-fields">
        <label>
          {{ t('用户', 'User') }}
          <select v-model="binding.username">
            <option
              v-for="user in overview?.users.filter((item) => item.role !== 'admin') ?? []"
              :key="user.username"
              :value="user.username"
            >
              {{ user.username }}
            </option>
          </select>
        </label>
        <label>
          {{ t('设备', 'Device') }}
          <select v-model="binding.device_id">
            <option value="">{{ t('不绑定设备', 'No device') }}</option>
            <option v-for="device in overview?.devices ?? []" :key="device.device_id" :value="device.device_id">
              {{ device.name }}
            </option>
          </select>
        </label>
        <label>
          {{ t('ALAS 配置', 'ALAS config') }}
          <select v-model="binding.config_name">
            <option v-for="name in configNames" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>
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
        <label class="check">
          <input v-model="binding.grant_view" type="checkbox" />
          {{ t('同时授予设备观看权限', 'Also grant device view access') }}
        </label>
      </div>
      <template #footer>
        <button class="btn" @click="bindingOpen = false">{{ t('取消', 'Cancel') }}</button>
        <button
          class="btn primary"
          :disabled="busy || !binding.username || !binding.config_name"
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
.page-head,
.actions,
.detail-head,
.detail-head > div,
.detail-head > div + div,
.master header,
.master header h2,
.search,
.list button,
.binding-main,
.binding-main > div,
.binding-card footer,
.config-actions,
.config-facts,
.config-facts > div,
.status-strip,
.tabs {
  display: flex;
  align-items: center;
}
.page-head,
.detail-head,
.master header {
  justify-content: space-between;
  gap: 12px;
}
.page-head h1 {
  margin: 0;
  font-size: 22px;
}
.page-head p {
  margin: 5px 0 0;
  color: var(--muted);
}
.actions {
  gap: 8px;
  flex-wrap: wrap;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-height: 38px;
  padding: 7px 11px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
  text-decoration: none;
  cursor: pointer;
}
.icon-btn svg {
  width: 16px;
  height: 16px;
}
.status-strip {
  gap: 8px;
  flex-wrap: wrap;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--panel);
}
.status-strip > div {
  display: grid;
  gap: 4px;
  flex: 1 1 110px;
  padding: 4px 8px;
}
.status-strip span,
.status-strip strong {
  font-size: 12px;
}
.status-strip span {
  color: var(--muted);
}
.tabs {
  gap: 6px;
  border-bottom: 1px solid var(--border);
}
.tabs button {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 42px;
  padding: 0 12px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--muted);
  font: inherit;
  cursor: pointer;
}
.tabs button[aria-pressed='true'] {
  border-bottom-color: var(--primary);
  color: var(--primary);
}
.tabs b {
  display: grid;
  place-items: center;
  min-width: 20px;
  padding: 2px 5px;
  border-radius: 99px;
  background: var(--hover);
  font-size: 10px;
}
.workspace {
  display: grid;
  grid-template-columns: minmax(240px, 0.8fr) minmax(0, 1.7fr);
  gap: 13px;
  min-height: 420px;
}
.master,
.detail {
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel);
}
.master {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.master header {
  padding: 14px 15px;
}
.master header h2 {
  margin: 0;
  font-size: 15px;
}
.master header > span {
  color: var(--muted);
  font-size: 12px;
}
.search {
  gap: 8px;
  margin: 0 12px 10px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 9px;
  color: var(--muted);
}
.search svg {
  width: 15px;
  height: 15px;
  flex: none;
}
.search input {
  width: 100%;
  min-width: 0;
  height: 36px;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font: inherit;
}
.list {
  display: grid;
  align-content: start;
  gap: 3px;
  padding: 0 8px 10px;
  overflow: auto;
}
.list button {
  width: 100%;
  gap: 9px;
  padding: 10px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}
.list button[aria-pressed='true'] {
  background: var(--soft, var(--hover));
  color: var(--primary);
}
.list button > svg {
  width: 17px;
  height: 17px;
  flex: none;
}
.list button > span {
  display: grid;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.list button strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}
.list button small {
  color: var(--muted);
  font-size: 11px;
}
.detail {
  display: grid;
  align-content: start;
  gap: 18px;
  padding: 18px;
}
.detail-head > div {
  gap: 10px;
  min-width: 0;
}
.detail-head > div + div {
  display: grid;
  gap: 3px;
  flex: 1;
}
.detail-head h2 {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: 18px;
}
.detail-head p {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
}
.avatar {
  display: grid;
  place-items: center;
  width: 38px;
  height: 38px;
  flex: none;
  border-radius: 12px;
  background: var(--soft, var(--hover));
  color: var(--primary);
}
.avatar svg {
  width: 19px;
}
.avatar.bot {
  color: #7455c4;
}
.binding-list {
  display: grid;
  gap: 9px;
}
.binding-card {
  display: grid;
  gap: 10px;
  padding: 13px;
  border: 1px solid var(--border);
  border-radius: 11px;
}
.binding-main {
  gap: 10px;
  min-width: 0;
}
.binding-main > svg {
  width: 18px;
  height: 18px;
  color: var(--primary);
}
.binding-main > div {
  display: grid;
  gap: 3px;
  min-width: 0;
  flex: 1;
}
.binding-main strong {
  overflow-wrap: anywhere;
}
.binding-main small {
  color: var(--muted);
  font-size: 11px;
}
.badge {
  color: var(--primary);
  font-size: 11px;
}
.permission-chips {
  display: flex;
  gap: 6px;
}
.permission-chips span {
  padding: 4px 7px;
  border-radius: 99px;
  background: var(--hover);
  color: var(--muted);
  font-size: 10px;
}
.binding-card footer {
  gap: 7px;
  flex-wrap: wrap;
}
.note,
.muted {
  padding: 12px;
  border-radius: 9px;
  background: var(--hover);
  color: var(--muted);
  font-size: 12px;
}
.config-facts {
  align-items: stretch;
  gap: 8px;
  flex-wrap: wrap;
}
.config-facts > div {
  display: grid;
  align-content: start;
  gap: 6px;
  flex: 1 1 130px;
  min-width: 0;
  padding: 12px;
  border-radius: 10px;
  background: var(--hover);
}
.config-facts span {
  color: var(--muted);
  font-size: 11px;
}
.config-facts strong {
  overflow-wrap: anywhere;
  font-size: 13px;
}
.config-actions {
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.empty {
  margin: 0;
  padding: 24px 10px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}
.error {
  color: var(--danger, #bd3333);
}
.check {
  display: flex;
  align-items: center;
  gap: 8px;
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
  font-size: 13px;
}
.icon-btn {
  width: 36px;
  min-height: 36px;
  padding: 8px;
}
.icon-btn:disabled {
  opacity: 0.5;
}
.muted {
  margin: 0;
}
.muted svg {
  width: 14px;
  vertical-align: middle;
}
@media (max-width: 740px) {
  .page-head {
    align-items: flex-start;
    flex-direction: column;
  }
  .actions {
    width: 100%;
  }
  .workspace {
    grid-template-columns: 1fr;
  }
  .master {
    max-height: 360px;
  }
  .detail-head {
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .detail-head .btn {
    margin-left: auto;
  }
  .menu-columns {
    grid-template-columns: 1fr;
  }
  .menu-columns section {
    max-height: 32vh;
  }
}
.resource-fields label:not(.check) {
  display: grid;
  gap: 6px;
}
.check {
  display: flex;
  align-items: center;
  gap: 7px;
}
</style>

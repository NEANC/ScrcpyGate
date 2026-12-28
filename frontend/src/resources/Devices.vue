<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Activity, CircleHelp, ExternalLink, Pencil, Plus, RefreshCw, Shield, Smartphone, Trash2 } from '@lucide/vue';
import { deviceStatus } from '../mirror/model';
import { request } from '../api';
import { errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';

interface Device {
  id: string;
  public_id?: string;
  name: string;
  address?: string;
  enabled: boolean;
  state?: string;
  adb_state?: string;
  session?: Record<string, unknown> | null;
  can_control?: boolean;
}
interface User {
  username: string;
  role: string;
  is_active?: boolean;
}
interface Grant {
  username: string;
  device_id: string;
  public_device_id?: string;
  assigned: boolean;
  can_view: boolean;
  can_control: boolean;
}
const devices = ref<Device[]>([]);
const loading = ref(false);
const error = ref('');
const selected = ref('');
const editor = ref(false);
const access = ref(false);
const deleting = ref(false);
const stoppingSession = ref(false);
const saving = ref(false);
const form = ref({ id: '', name: '', address: '', enabled: true });
const users = ref<User[]>([]);
const grants = ref<Grant[]>([]);
const accessDraft = ref<Grant[]>([]);
const alasBindings = ref<
  Array<{ username: string; config_name: string; device_id: string; can_run: boolean; can_edit: boolean }>
>([]);
const accessUser = ref('');
const device = computed(() => devices.value.find((item) => item.id === selected.value));
const userGrants = computed(() => accessDraft.value);

// Load the current administrator inventory and retain selection only while its device exists.
async function load() {
  loading.value = true;
  error.value = '';
  try {
    const result = await request<{ devices: Device[] }>('/api/admin/devices');
    devices.value = result.devices ?? [];
    if (!devices.value.some((item) => item.id === selected.value)) selected.value = devices.value[0]?.id ?? '';
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    loading.value = false;
  }
}

// Probe only the selected device through the server's ADB test endpoint.
async function probe() {
  if (!device.value) return;
  try {
    await request(`/api/admin/devices/${encodeURIComponent(device.value.id)}/adb/test`, {
      method: 'POST',
      body: {},
    });
    await load();
    toast(t('设备状态已刷新', 'Device status refreshed'), 'success');
  } catch (reason) {
    toast(errorText(reason), 'error');
  }
}

// Open a fresh create or edit form from the selected inventory row.
function openEditor(item?: Device) {
  form.value = item
    ? { id: item.id, name: item.name, address: item.address ?? '', enabled: item.enabled }
    : { id: '', name: '', address: '', enabled: true };
  editor.value = true;
}

// Use the same ADB status terms in the inventory and the viewer.
function statusOf(row: Device) {
  const state = row.enabled ? row.adb_state || row.state || 'unknown' : 'disabled';
  return deviceStatus({ state, online: state === 'device' });
}

// Save one device through the Go upsert route and refresh the server snapshot.
async function saveDevice() {
  saving.value = true;
  try {
    const result = await request<{ device_id: string }>('/api/admin/devices', {
      method: 'PUT',
      body: {
        device_id: form.value.id || undefined,
        name: form.value.name.trim(),
        address: form.value.address.trim(),
        enabled: form.value.enabled,
      },
    });
    const savedId = form.value.id || result.device_id;
    editor.value = false;
    await load();
    selected.value = savedId;
    toast(t('设备已保存', 'Device saved'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    saving.value = false;
  }
}

// Delete only after the native confirmation dialog has been accepted.
async function removeDevice() {
  if (!device.value) return;
  try {
    await request(`/api/admin/devices/${encodeURIComponent(device.value.id)}`, { method: 'DELETE' });
    deleting.value = false;
    await load();
    toast(t('设备已删除', 'Device deleted'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Persist enabled state through the same upsert route, preserving the other fields.
async function setEnabled(enabled: boolean) {
  if (!device.value) return;
  try {
    await request('/api/admin/devices', {
      method: 'PUT',
      body: { device_id: device.value.id, name: device.value.name, address: device.value.address, enabled },
    });
    await load();
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Load permission rows and ALAS assignments before opening the access editor.
async function openAccess() {
  if (!device.value) return;
  access.value = true;
  try {
    const catalog = await request<{ users: User[]; permissions: Grant[] }>('/api/admin/permissions');
    const alasResult = await request<{
      assignments: Array<{
        username: string;
        config_name: string;
        device_id: string;
        can_run: boolean;
        can_edit: boolean;
        is_default: boolean;
      }>;
    }>('/api/admin/alas/permissions').then(
      (result) => ({ assignments: result.assignments ?? [] }),
      () => ({ assignments: [] }),
    );
    users.value = catalog.users.filter((item) => item.role !== 'admin');
    grants.value = catalog.permissions.filter(
      (item) => item.device_id === device.value?.id || item.public_device_id === device.value?.id,
    );
    alasBindings.value = alasResult.assignments.filter(
      (item) => item.device_id === device.value?.id || item.device_id === device.value?.public_id,
    );
    selectAccessUser(
      users.value.some((item) => item.username === accessUser.value)
        ? accessUser.value
        : (users.value[0]?.username ?? ''),
    );
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Start a fresh, isolated edit draft for the selected account.
function selectAccessUser(username: string) {
  accessUser.value = username;
  accessDraft.value = grants.value.filter((item) => item.username === username).map((item) => ({ ...item }));
}

// Create a local grant row when view access is first enabled for a user.
function setView(deviceId: string, event: Event) {
  const canView = (event.target as HTMLInputElement).checked;
  const row = accessDraft.value.find((item) => item.device_id === deviceId || item.public_device_id === deviceId);
  if (row) {
    row.can_view = canView;
    if (!canView) row.can_control = false;
    return;
  }
  const target = devices.value.find((item) => item.id === deviceId);
  if (canView && target)
    accessDraft.value.push({
      username: accessUser.value,
      device_id: deviceId,
      public_device_id: deviceId,
      assigned: true,
      can_view: true,
      can_control: false,
    });
}

// Remove one ALAS config binding from the current device.
async function unbindAlas(item: { username: string; config_name: string }) {
  try {
    await request('/api/admin/alas/permissions', {
      method: 'PUT',
      body: { username: item.username, config_name: item.config_name, enabled: false },
    });
    await openAccess();
    toast(t('ALAS 关联已解除', 'ALAS binding removed'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Save the device view and control grant selected for one user.
async function saveAccess(grant: Grant) {
  try {
    await request('/api/admin/permissions', {
      method: 'PUT',
      body: {
        username: grant.username,
        device_id: grant.public_device_id || grant.device_id,
        can_view: grant.can_view,
        can_control: grant.can_control,
      },
    });
    await openAccess();
    toast(t('设备授权已保存', 'Device access saved'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Stop a running mirror session with the native stop route.
async function stopSession() {
  if (!device.value) return;
  try {
    await request(`/api/devices/${encodeURIComponent(device.value.id)}/mirror/stop`, { method: 'POST', body: {} });
    stoppingSession.value = false;
    await load();
  } catch (reason) {
    error.value = errorText(reason);
  }
}

// Release an existing control lease from the selected device.
async function releaseControl() {
  if (!device.value) return;
  try {
    await request(`/api/devices/${encodeURIComponent(device.value.id)}/control/release`, {
      method: 'POST',
      body: {},
    });
    await load();
  } catch (reason) {
    error.value = errorText(reason);
  }
}

onMounted(load);
</script>

<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h1>{{ t('设备管理', 'Device management') }}</h1>
        <p>
          {{ t('维护 ADB 设备、连接状态和访问授权', 'Manage ADB devices, connection state, and access grants') }}
        </p>
      </div>
      <div class="actions">
        <button class="btn" type="button" :disabled="loading" @click="load">
          <RefreshCw />
          {{ t('刷新', 'Refresh') }}
        </button>
        <button class="btn primary" type="button" @click="openEditor()">
          <Plus />
          {{ t('新增设备', 'Add device') }}
        </button>
      </div>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="loading && !devices.length" class="empty">{{ t('正在加载设备…', 'Loading devices…') }}</div>
    <div v-else-if="!devices.length" class="empty">
      <Smartphone />
      <strong>{{ t('暂无设备', 'No devices') }}</strong>
      <span>{{ t('添加 ADB 地址以开始管理', 'Add an ADB address to get started') }}</span>
    </div>
    <div v-else class="device-layout">
      <section class="device-list" aria-label="设备列表">
        <button
          v-for="item in devices"
          :key="item.id"
          type="button"
          class="device-row"
          :aria-pressed="selected === item.id"
          @click="selected = item.id"
        >
          <Smartphone />
          <span>
            <strong>{{ item.name }}</strong>
            <small>{{ item.address }}</small>
          </span>
          <i :class="['state-dot', item.state === 'device' ? 'online' : '']" />
          <small>{{ statusOf(item) }}</small>
        </button>
      </section>
      <section v-if="device" class="detail-panel">
        <header>
          <div>
            <h2>{{ device.name }}</h2>
            <p>{{ device.address }}</p>
          </div>
          <span :class="['state-chip', device.state === 'device' && device.enabled ? 'online' : '']">
            {{ statusOf(device) }}
          </span>
        </header>
        <div class="facts">
          <div>
            <span>{{ t('ADB 状态', 'ADB state') }}</span>
            <strong>{{ statusOf(device) }}</strong>
          </div>
          <div>
            <span>{{ t('投屏会话', 'Mirror session') }}</span>
            <strong>{{ device.session ? t('运行中', 'Running') : t('未启动', 'Stopped') }}</strong>
          </div>
          <div>
            <span>{{ t('控制授权', 'Control access') }}</span>
            <strong>
              {{ device.can_control ? t('已授权', 'Granted') : t('管理员控制', 'Admin control') }}
            </strong>
          </div>
        </div>
        <div class="detail-actions">
          <button class="btn" type="button" data-action="probe" @click="probe">
            <Activity />
            {{ t('测试连接', 'Test connection') }}
          </button>
          <button class="btn" type="button" @click="openAccess">
            <Shield />
            {{ t('访问授权', 'Access') }}
          </button>
          <button class="btn" type="button" @click="openEditor(device)">
            <Pencil />
            {{ t('编辑', 'Edit') }}
          </button>
          <button class="btn" type="button" @click="setEnabled(!device.enabled)">
            {{ device.enabled ? t('停用', 'Disable') : t('启用', 'Enable') }}
          </button>
          <button v-if="device.session" class="btn" type="button" @click="stoppingSession = true">
            {{ t('停止投屏', 'Stop mirror') }}
          </button>
          <button v-if="device.session" class="btn" type="button" @click="releaseControl">
            {{ t('释放控制权', 'Release control') }}
          </button>
          <button class="btn danger" type="button" @click="deleting = true">
            <Trash2 />
            {{ t('删除', 'Delete') }}
          </button>
        </div>
        <a
          v-if="device.enabled"
          class="open-link"
          :href="`/mirror?device=${encodeURIComponent(device.public_id || device.id)}`"
        >
          <ExternalLink />
          {{ t('打开投屏工作台', 'Open mirror workbench') }}
        </a>
      </section>
    </div>
    <Dialog
      v-if="editor"
      :title="form.id ? t('编辑设备', 'Edit device') : t('新增设备', 'Add device')"
      @close="editor = false"
    >
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <form id="device-form" class="device-form" @submit.prevent="saveDevice">
        <label>
          {{ t('设备名称', 'Name') }}
          <input v-model="form.name" required maxlength="100" autocomplete="off" />
        </label>
        <label>
          {{ t('ADB 地址', 'ADB address') }}
          <input v-model="form.address" required placeholder="192.168.1.10:5555" autocomplete="off" />
        </label>
        <label class="check">
          <input v-model="form.enabled" type="checkbox" />
          {{ t('启用设备', 'Enable device') }}
        </label>
      </form>
      <template #footer>
        <button class="btn" type="button" @click="editor = false">{{ t('取消', 'Cancel') }}</button>
        <button class="btn primary" type="submit" form="device-form" :disabled="saving">
          {{ t('保存', 'Save') }}
        </button>
      </template>
    </Dialog>
    <Dialog v-if="deleting" :title="t('删除设备', 'Delete device')" @close="deleting = false">
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <p>
        {{
          t(
            `确定删除设备「${device?.name}」？设备的运行配置和权限也会一并清除。`,
            'Delete this device and its runtime settings and grants?',
          )
        }}
      </p>
      <template #footer>
        <button class="btn" type="button" @click="deleting = false">{{ t('取消', 'Cancel') }}</button>
        <button class="btn danger" type="button" @click="removeDevice">{{ t('确认删除', 'Delete') }}</button>
      </template>
    </Dialog>
    <Dialog v-if="stoppingSession" :title="t('停止投屏会话', 'Stop mirror session')" @close="stoppingSession = false">
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <p>{{ t(`确定停止「${device?.name}」的投屏会话？`, 'Stop this device mirror session?') }}</p>
      <template #footer>
        <button class="btn" type="button" @click="stoppingSession = false">{{ t('取消', 'Cancel') }}</button>
        <button class="btn danger" type="button" @click="stopSession">
          {{ t('停止投屏', 'Stop mirror') }}
        </button>
      </template>
    </Dialog>
    <Dialog
      v-if="access"
      :title="`${t('设备访问授权', 'Device access')} · ${device?.name ?? ''}`"
      wide
      @close="access = false"
    >
      <p v-if="error" role="alert" class="error mb-2">{{ error }}</p>
      <label class="access-user">
        {{ t('用户', 'User') }}
        <select :value="accessUser" @change="selectAccessUser(($event.target as HTMLSelectElement).value)">
          <option v-for="user in users" :key="user.username" :value="user.username">
            {{ user.username }}
          </option>
        </select>
      </label>
      <div v-for="item in devices.filter((item) => item.id === device?.id)" :key="item.id" class="grant-row">
        <strong>{{ item.name }}</strong>
        <label>
          <input
            :checked="
              userGrants.find((grant) => grant.device_id === item.id || grant.public_device_id === item.id)?.can_view ??
              false
            "
            type="checkbox"
            @change="setView(item.id, $event)"
          />
          {{ t('观看', 'View') }}
        </label>
        <label v-if="userGrants.find((grant) => grant.device_id === item.id || grant.public_device_id === item.id)">
          <input
            v-model="
              userGrants.find((grant) => grant.device_id === item.id || grant.public_device_id === item.id)!.can_control
            "
            type="checkbox"
            :disabled="
              !userGrants.find((grant) => grant.device_id === item.id || grant.public_device_id === item.id)?.can_view
            "
          />
          {{ t('控制', 'Control') }}
        </label>
        <button
          v-if="userGrants.find((grant) => grant.device_id === item.id || grant.public_device_id === item.id)"
          class="btn"
          type="button"
          @click="
            saveAccess(userGrants.find((grant) => grant.device_id === item.id || grant.public_device_id === item.id)!)
          "
        >
          {{ t('保存', 'Save') }}
        </button>
      </div>
      <h3>{{ t('ALAS 关联', 'ALAS bindings') }}</h3>
      <div v-for="item in alasBindings" :key="item.username + item.config_name" class="grant-row">
        <strong>{{ item.username }} · {{ item.config_name }}</strong>
        <span>{{ item.can_run ? t('可运行', 'Can run') : t('只读', 'Read only') }}</span>
        <button class="btn danger" type="button" @click="unbindAlas(item)">
          {{ t('解除关联', 'Unbind') }}
        </button>
      </div>
      <p class="muted">
        <CircleHelp />
        {{
          t('ALAS 配置绑定会管理所需的设备观看权限。', 'ALAS config bindings manage their required device view access.')
        }}
      </p>
      <template #footer>
        <button class="btn" type="button" @click="access = false">{{ t('关闭', 'Close') }}</button>
      </template>
    </Dialog>
  </section>
</template>

<style scoped>
.page-head,
.actions,
.detail-panel > header,
.detail-actions,
.open-link,
.facts,
.facts > div,
.device-row,
.grant-row {
  display: flex;
  align-items: center;
}
.page-head,
.detail-panel > header {
  justify-content: space-between;
  gap: 16px;
}
.page-head h1,
.detail-panel h2 {
  margin: 0;
  font-size: 22px;
}
.page-head p,
.detail-panel > header p {
  margin: 5px 0 0;
  color: var(--muted);
}
.actions,
.detail-actions {
  gap: 8px;
  flex-wrap: wrap;
}
.open-link svg {
  width: 16px;
  height: 16px;
}
.device-layout {
  display: grid;
  grid-template-columns: minmax(240px, 0.8fr) minmax(0, 1.7fr);
  gap: 14px;
}
.device-list,
.detail-panel {
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel);
  padding: 12px;
}
.device-row {
  width: 100%;
  gap: 10px;
  padding: 12px 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.device-row[aria-pressed='true'] {
  background: var(--soft, var(--hover));
}
.device-row > span {
  display: grid;
  min-width: 0;
  flex: 1;
}
.device-row small {
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.state-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #9299a6;
}
.state-dot.online {
  background: #22a06b;
}
.detail-panel {
  display: grid;
  align-content: start;
  gap: 18px;
  padding: 20px;
}
.state-chip {
  border-radius: 99px;
  padding: 6px 10px;
  background: var(--hover);
  color: var(--muted);
  font-size: 12px;
}
.state-chip.online {
  background: #e6f6ed;
  color: #14734a;
}
.facts {
  gap: 10px;
  flex-wrap: wrap;
}
.facts > div {
  flex: 1 1 120px;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  padding: 12px;
  border-radius: 10px;
  background: var(--hover);
}
.facts span,
.muted {
  color: var(--muted);
  font-size: 12px;
}
.open-link {
  gap: 6px;
  color: var(--primary);
  text-decoration: none;
}
.empty {
  display: grid;
  place-items: center;
  gap: 8px;
  min-height: 190px;
  border: 1px dashed var(--border);
  border-radius: 14px;
  color: var(--muted);
}
.error {
  color: var(--danger, #bd3333);
}
.grant-row label {
  display: flex;
  align-items: center;
  gap: 7px;
}
.grant-row {
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px 0;
  border-top: 1px solid var(--border);
}
.grant-row strong {
  flex: 1;
}
.muted svg {
  width: 15px;
  vertical-align: middle;
}
.device-form {
  display: grid;
  gap: 14px;
}
.device-form > label {
  display: grid;
  gap: 7px;
}
.device-form input:not([type='checkbox']) {
  min-height: 40px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
}
.device-form .check {
  display: flex;
  align-items: center;
  gap: 8px;
}
.access-user {
  display: grid;
  gap: 7px;
  margin-bottom: 12px;
}
.access-user select {
  min-height: 38px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--panel);
  color: var(--text);
  font: inherit;
}
@media (max-width: 760px) {
  .device-layout {
    grid-template-columns: 1fr;
  }
  .page-head {
    align-items: flex-start;
    flex-direction: column;
  }
  .actions {
    width: 100%;
  }
}
</style>

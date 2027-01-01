<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { request } from '../api';
import { dateTime, errorText, t } from '../app';
import Dialog from '../components/Dialog.vue';

type Confirm = 'disable' | 'clear' | 'restart';
type Action = 'enable' | 'external' | Confirm;
interface Status {
  enabled: boolean;
  configured: boolean;
  external: boolean;
  externalAvailable: boolean;
  state: string;
  message?: string;
  name?: string;
  domain?: string;
  group?: string;
  fingerprint?: string;
  transport?: string;
  latencyMs?: number;
  expires?: number;
}
const status = ref<Status>();
const external = ref(false);
const code = ref('');
const failure = ref('');
const saving = ref(false);
const confirmation = ref<Confirm>();
const canEnable = computed(() => external.value || status.value?.configured || !!code.value.trim());
const labels = computed<Record<string, string>>(() => ({
  online: t('已连接网关', 'Connected to gateway'),
  starting: t('连接中', 'Connecting'),
  approval: t('等待审批', 'Awaiting approval'),
  waiting: t('等待连接', 'Waiting for connection'),
  error: t('连接失败', 'Connection failed'),
  disabled: t('已关闭', 'Off'),
  external: t('使用外部 RDC', 'Using external RDC'),
}));
const prompts = computed(() => ({
  clear: t('清除内置凭据？', 'Forget built-in credentials?'),
  disable: t('关闭 RDS 组网？', 'Turn off RDS networking?'),
  restart: t('重新连接 RDS？', 'Reconnect to RDS?'),
}));
let timer: number | undefined;
let pending: AbortController | undefined;

// Never let a slow status response overwrite a newer action or an unsubmitted selection.
function cancelPending() {
  window.clearTimeout(timer);
  pending?.abort();
}

async function update(action?: Action) {
  if (saving.value) return;
  cancelPending();
  confirmation.value = undefined;
  const controller = pending = new AbortController();
  const body = action === 'enable' && code.value.trim() ? { action, code: code.value.trim() } : { action };
  saving.value = !!action;
  if (action) code.value = '';
  try {
    const next = await request<Status>('/api/admin/settings/rds', {
      signal: controller.signal,
      ...(action && { method: 'PUT', body }),
    });
    if (controller.signal.aborted) return;
    if (action || !status.value || next.enabled || next.external !== status.value.external) external.value = next.external;
    status.value = next;
    failure.value = '';
  } catch (e) {
    if (!controller.signal.aborted) failure.value = errorText(e);
  } finally {
    if (!controller.signal.aborted) {
      saving.value = false;
      if (status.value?.enabled) timer = window.setTimeout(poll, 4000);
    }
  }
}
function poll() {
  if (status.value?.enabled && !document.hidden && !confirmation.value) void update();
}
function ask(action: Confirm) {
  cancelPending();
  confirmation.value = action;
}
onMounted(() => {
  void update();
  document.addEventListener('visibilitychange', poll);
});
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', poll);
  cancelPending();
  code.value = '';
});
</script>

<template>
  <section class="card stack rds">
    <div class="toolbar justify-between">
      <h2>{{ t('RDS 组网', 'RDS networking') }}</h2>
      <label class="toolbar">
        {{ status?.enabled ? t('已开启', 'On') : t('已关闭', 'Off') }}
        <input
          type="checkbox" role="switch" class="switch" aria-label="RDS"
          :aria-checked="!!status?.enabled" :checked="!!status?.enabled"
          :disabled="saving || !status || (!status.enabled && !canEnable)"
          @click.prevent="status?.enabled ? ask('disable') : update(external ? 'external' : 'enable')"
        />
      </label>
    </div>
    <template v-if="status">
      <div class="tabs" role="group" :aria-label="t('组网客户端', 'Network client')">
        <button type="button" data-rdc="internal" :aria-pressed="!external"
          :disabled="saving || status.enabled" @click="external = false">
          {{ t('内置客户端', 'Built-in client') }}
        </button>
        <button type="button" data-rdc="external" :aria-pressed="external"
          :disabled="saving || status.enabled" @click="external = true; code = ''">
          {{ t('外部 RDC', 'External RDC') }}
        </button>
      </div>
      <p v-if="external" class="muted">
        {{ status.externalAvailable
          ? t('已检测到宿主机 RDC。请为该连接允许 TCP 15788，无需再次注册。',
              'Host RDC detected. Allow TCP 15788 on that connection. No new enrollment is required.')
          : t('等待宿主机 RDC。容器部署请连接宿主机的专用套接字。外部模式不会启动内置客户端。',
              'Waiting for the host RDC. Containers need the dedicated host socket. The built-in client stays off.') }}
      </p>
      <template v-else>
        <p class="muted">{{ t('向同组设备提供 Gate 数据和视频。登录和设备权限仍由 Gate 校验。',
          'Share Gate data and video with group members. Gate still checks sign-in and device permissions.') }}</p>
        <label v-if="!status.enabled" class="field">
          {{ t('RDS 连接码', 'RDS connection code') }}
          <input
            v-model="code" type="password" autocomplete="new-password" maxlength="4096"
            autocapitalize="none" spellcheck="false" :disabled="saving"
            :placeholder="status.configured ? t('已保存，留空复用', 'Saved. Leave blank to reuse.')
              : t('粘贴共享码或 Gate 专用设备码', 'Paste a shared code or dedicated Gate device code')"
          />
          <small v-if="status.externalAvailable" class="muted">{{ t('可选择外部 RDC 复用宿主机连接。', 'Select External RDC to reuse the host connection.') }}</small>
        </label>
      </template>
      <div class="toolbar break-all" role="status">
        <strong class="tag">{{ labels[status.state] || t('正在检查', 'Checking') }}</strong>
        <b v-if="status.fingerprint">{{ t('审批指纹', 'Fingerprint') }} {{ status.fingerprint }}</b>
        <span v-if="status.name">{{ [status.name, status.group, status.domain].filter(Boolean).join(' · ') }}</span>
        <span v-if="status.transport">{{ status.transport }}</span>
        <span v-if="status.latencyMs">{{ status.latencyMs }} ms</span>
        <span v-if="status.expires">{{ t('到期时间', 'Expires') }} {{ dateTime(status.expires) }}</span>
        <span v-if="status.message">{{ status.message }}</span>
      </div>
      <p v-if="status.enabled" class="muted">{{ t('切换客户端前请先关闭组网。关闭只断开 Gate，不会停止宿主机 RDC。',
        'Turn off networking before switching clients. This disconnects Gate and leaves the host RDC running.') }}</p>
    </template>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <div class="actions">
      <button type="button" class="btn" :disabled="saving" @click="update()">{{ t('刷新', 'Refresh') }}</button>
      <button v-if="status?.enabled" type="button" class="btn" :disabled="saving" @click="ask('restart')">
        {{ t('重新连接', 'Reconnect') }}
      </button>
      <button v-if="!external && status?.configured" type="button" class="btn danger" :disabled="saving" @click="ask('clear')">
        {{ t('清除内置凭据', 'Forget built-in credentials') }}
      </button>
    </div>
    <Dialog v-if="confirmation" :title="prompts[confirmation]" @close="update()">
      <div class="stack">
        <p v-if="status?.enabled">{{ t('当前 RDS 会话将断开。请先确认可通过其他入口恢复连接。',
          'Active RDS sessions will disconnect. Verify another way to connect first.') }}</p>
        <p v-if="confirmation === 'clear'">{{ t('下次连接需要重新输入连接码。RDS 服务器上的设备需另行撤销。',
          'You will need a code next time. Revoke the device on the RDS server separately.') }}</p>
      </div>
      <template #footer>
        <button type="button" class="btn" @click="update()">{{ t('取消', 'Cancel') }}</button>
        <button type="button" class="btn danger" @click="update(confirmation)">{{ t('确认', 'Confirm') }}</button>
      </template>
    </Dialog>
  </section>
</template>

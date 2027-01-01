<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Download, RefreshCw, RotateCcw, Save, Upload, Wrench } from '@lucide/vue';
import { download, request } from '../api';
import { errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import Rds from './Rds.vue';
import Runtime from './Runtime.vue';

interface Settings {
  accessLogEnabled: boolean;
  accessRetentionDays: number;
  expiryReminderDays: number;
  logRetentionDays: number;
  runtimeRetentionDays: number;
}
interface Snapshot {
  settings: Settings;
  webEnabled?: boolean;
  rdsSupported?: boolean;
  version: string;
  timezone: string;
  serverTime: number;
}
const data = ref<Snapshot>();
const original = ref('');
const busy = ref(false);
const failure = ref('');
const confirmWebOff = ref(false);
const importing = ref<HTMLInputElement>();
const dirty = () => !!data.value && JSON.stringify(data.value.settings) !== original.value;

// Load server-managed retention and access-record settings.
async function load() {
  busy.value = true;
  failure.value = '';
  try {
    data.value = await request<Snapshot>('/api/admin/settings');
    original.value = JSON.stringify(data.value.settings);
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Keep delivery out of the retention draft, imports and resets.
async function setWeb(enabled: boolean) {
  if (busy.value || typeof data.value?.webEnabled !== 'boolean') return;
  confirmWebOff.value = false;
  busy.value = true;
  failure.value = '';
  try {
    const result = await request<{ enabled: boolean }>('/api/admin/settings/web', {
      method: 'PUT',
      body: { enabled },
    });
    if (result.enabled !== enabled) throw new Error(t('请刷新以核实网页分发状态。', 'Refresh to verify web delivery.'));
    data.value.webEnabled = enabled;
    toast(enabled ? t('网页分发已开启', 'Web delivery enabled') : t('网页分发已关闭', 'Web delivery disabled'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Save only public site settings validated by the existing server endpoint.
async function save() {
  if (!data.value || !dirty() || busy.value) return;
  busy.value = true;
  failure.value = '';
  try {
    data.value = await request<Snapshot>('/api/admin/settings', { method: 'PUT', body: data.value.settings });
    original.value = JSON.stringify(data.value.settings);
    toast(t('站点设置已保存', 'Site settings saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Import only files selected by the administrator and let the server validate every section.
async function importFile(file?: File) {
  if (!file) return;
  busy.value = true;
  failure.value = '';
  try {
    const settings = JSON.parse(await file.text());
    await request('/api/admin/settings/import', { method: 'POST', body: { settings } });
    await load();
    toast(t('设置已导入', 'Settings imported'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
  if (importing.value) importing.value.value = '';
}

// Confirm settings reset before replacing the currently saved site values.
async function reset() {
  if (!confirm(t('恢复所有站点设置默认值？', 'Reset all site settings to defaults?'))) return;
  busy.value = true;
  failure.value = '';
  try {
    data.value = await request<Snapshot>('/api/admin/settings/reset', { method: 'POST' });
    original.value = JSON.stringify(data.value.settings);
    toast(t('设置已恢复默认值', 'Defaults restored'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Run supported server maintenance actions with visible completion feedback.
async function maintenance(action: 'reload-config' | 'clean-sessions') {
  if (action === 'clean-sessions' && !confirm(t('关闭所有正在进行的投屏？', 'Stop every active cast session?'))) return;
  busy.value = true;
  failure.value = '';
  try {
    const result = await request<{ stopped?: number }>('/api/admin/settings/maintenance', {
      method: 'POST',
      body: { action },
    });
    toast(
      action === 'clean-sessions'
        ? t('已关闭 ' + (result.stopped ?? 0) + ' 个投屏会话', 'Stopped ' + (result.stopped ?? 0) + ' cast sessions')
        : t('配置已重新加载', 'Configuration reloaded'),
      'success',
    );
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Export the server's curated public configuration bundle.
async function exportFile() {
  try {
    await download('/api/admin/settings/export');
  } catch (e) {
    failure.value = errorText(e);
  }
}
onMounted(() => {
  void load();
});
</script>
<template>
  <div class="page site-settings">
    <header class="page-head">
      <div>
        <h1>{{ t('站点设置', 'Site settings') }}</h1>
        <p>{{ t('登录页、记录保留与部署诊断', 'Sign-in page, retention, and deployment diagnostics') }}</p>
      </div>
      <button class="btn" :disabled="busy" @click="load">
        <RefreshCw :class="{ spin: busy }" />
        {{ t('刷新', 'Refresh') }}
      </button>
    </header>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <section v-if="typeof data?.webEnabled === 'boolean'" class="card stack">
      <div class="toolbar justify-between">
        <h2>{{ t('网页分发', 'Web delivery') }}</h2>
        <label class="toolbar">
          {{ data.webEnabled ? t('已开启', 'On') : t('已关闭', 'Off') }}
          <input
            type="checkbox" role="switch" class="switch" :aria-label="t('网页分发', 'Web delivery')"
            aria-describedby="web-description" :aria-checked="data.webEnabled" :checked="data.webEnabled"
            :disabled="busy" @click.prevent="data.webEnabled ? confirmWebOff = true : setWeb(true)"
          />
        </label>
      </div>
      <p id="web-description" class="muted">
        {{ data.webEnabled
          ? t('浏览器可访问工作台、后台和 ALAS 网页。关闭后仅提供客户端所需的数据接口。',
              'Browsers can open the workbench, administration and ALAS pages. Turn this off to serve only client data.')
          : t('网页已关闭。客户端仍可登录、投屏和操作 ALAS。重新开启后可用浏览器访问。',
              'Web pages are off. Clients can still sign in, cast and manage ALAS. Turn this on to restore browser access.') }}
      </p>
    </section>
    <Dialog v-if="confirmWebOff" :title="t('关闭网页分发？', 'Turn off web delivery?')" @close="confirmWebOff = false">
      <div class="stack">
        <p>{{ t('浏览器将无法打开或刷新登录页、工作台、后台和 ALAS 网页。已打开的页面可能暂时可用。',
                'Browsers cannot open or reload sign-in, the workbench, administration or ALAS pages. Open pages may keep working temporarily.') }}</p>
        <p>{{ t('请先确认能在内置工作台的客户端中以管理员身份登录。要恢复浏览器访问，请在客户端的“后台 → 站点设置”重新开启网页分发。',
                'First verify admin sign-in with a client that bundles the workbench. To restore browser access, enable Web delivery in Administration → Site settings in that client.') }}</p>
      </div>
      <template #footer>
        <button type="button" class="btn" @click="confirmWebOff = false">{{ t('取消', 'Cancel') }}</button>
        <button type="button" class="btn danger" :disabled="busy" @click="setWeb(false)">{{ t('确认关闭', 'Turn off') }}</button>
      </template>
    </Dialog>
    <Rds v-if="data?.rdsSupported === true" />
    <Runtime area="site" />
    <form v-if="data" class="card retention" @submit.prevent="save">
      <h2>{{ t('记录保留', 'Record retention') }}</h2>
      <label class="toolbar">
        {{ t('记录访问明细', 'Record access details') }}
        <input v-model="data.settings.accessLogEnabled" type="checkbox" role="switch" class="switch" />
      </label>
      <div>
        <label class="field">
          {{ t('访问记录保留', 'Access record retention') }}
          <select v-model.number="data.settings.accessRetentionDays" :disabled="!data.settings.accessLogEnabled">
            <option v-for="days in [0, 1, 3, 7, 15, 30]" :key="days" :value="days">
              {{ days === 0 ? t('不限', 'Unlimited') : t(days + ' 天', days + ' days') }}
            </option>
          </select>
        </label>
        <label class="field">
          {{ t('审计记录保留', 'Audit record retention') }}
          <select v-model.number="data.settings.logRetentionDays">
            <option v-for="days in [0, 1, 3, 7, 15, 30]" :key="days" :value="days">
              {{ days === 0 ? t('不限', 'Unlimited') : t(days + ' 天', days + ' days') }}
            </option>
          </select>
        </label>
        <label class="field">
          {{ t('运行日志保留', 'Runtime log retention') }}
          <select v-model.number="data.settings.runtimeRetentionDays">
            <option v-for="days in [0, 1, 3, 7, 15, 30]" :key="days" :value="days">
              {{ days === 0 ? t('不限', 'Unlimited') : t(days + ' 天', days + ' days') }}
            </option>
          </select>
        </label>
        <label class="field">
          {{ t('到期提醒提前天数', 'Expiry reminder lead time') }}
          <input v-model.number="data.settings.expiryReminderDays" type="number" min="0" max="90" />
        </label>
      </div>
      <div class="actions">
        <button class="btn primary" :disabled="busy || !dirty()" type="submit">
          <Save />
          {{ t('保存设置', 'Save settings') }}
        </button>
      </div>
    </form>
    <section class="card stack maintenance">
      <h2>{{ t('配置维护', 'Configuration maintenance') }}</h2>
      <p class="muted">
        {{
          t(
            '导出包包含公开设置和引用，不含密码或令牌。导入会先由服务端完整校验。',
            'Exports contain public settings and references, without passwords or tokens. Imports are validated by the server.',
          )
        }}
      </p>
      <div class="actions">
        <button class="btn" :disabled="busy" @click="exportFile">
          <Download />
          {{ t('导出配置', 'Export settings') }}
        </button>
        <button class="btn" :disabled="busy" @click="importing?.click()">
          <Upload />
          {{ t('导入配置', 'Import settings') }}
        </button>
        <input
          ref="importing"
          class="sr-only"
          type="file"
          accept="application/json,.json"
          @change="importFile(($event.target as HTMLInputElement).files?.[0])"
        />
      </div>
      <div class="actions">
        <button class="btn" :disabled="busy" @click="maintenance('reload-config')">
          <Wrench />
          {{ t('重新加载运行配置', 'Reload runtime settings') }}
        </button>
        <button class="btn danger" :disabled="busy" @click="maintenance('clean-sessions')">
          {{ t('关闭所有投屏会话', 'Stop all cast sessions') }}
        </button>
        <button class="btn danger" :disabled="busy" @click="reset">
          <RotateCcw />
          {{ t('恢复默认', 'Reset settings') }}
        </button>
      </div>
      <small v-if="data" class="muted">
        {{ t('服务器版本', 'Server version') }} {{ data.version }} · {{ data.timezone }}
      </small>
    </section>
  </div>
</template>
<style scoped>
.page.site-settings { max-width: 1024px; }
.retention { container-type: inline-size; }
.retention h2 { margin-bottom: 14px; }
.retention label {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 56%;
  align-items: center;
  gap: 10px;
  padding: 12px 0;
  border-top: 1px solid var(--border);
  font-size: var(--ui-font);
  font-weight: var(--ui-weight);
}
.retention .actions, .maintenance .actions + .actions { padding-top: 12px; border-top: 1px solid var(--border); }
.retention .actions { justify-content: flex-end; }
.maintenance { gap: 12px; }
@container (max-width: 520px) {
  .retention .field { grid-template-columns: 1fr; gap: 6px; }
  .retention .toolbar { grid-template-columns: 1fr auto; }
}
</style>

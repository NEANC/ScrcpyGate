<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { Download, RefreshCw, Trash2 } from '@lucide/vue';
import { request } from '../api';
import { t, errorText, toast } from '../app';
import { archive } from './logfiles';
import Retention from './Retention.vue';
import Runtime from '../settings/Runtime.vue';

interface Usage {
  active_bytes: number;
  rotated_bytes: number;
  rotated_count: number;
  access_bytes: number;
  audit_bytes: number;
  alas_bytes: number;
  video_bytes: number;
  snapshot: string;
}
interface RetentionSettings {
  logRetentionDays: number;
  runtimeRetentionDays: number;
  accessRetentionDays: number;
}
const report = ref<Usage>();
const settings = ref<RetentionSettings>();
const days = ref<RetentionSettings>();
const error = ref('');
const busy = ref(false);
const loading = ref(false);
const exporting = ref(false);

// Format disk and transient memory independently.
function size(bytes: number) {
  return bytes >= 1048576
    ? (bytes / 1048576).toFixed(1) + ' MiB'
    : bytes >= 1024
      ? (bytes / 1024).toFixed(1) + ' KiB'
      : (bytes || 0) + ' B';
}

// Require a fresh inventory after every cleanup attempt, even on conflicts.
async function inventory(clean = false) {
  if (loading.value) return;
  const target = report.value;
  if (
    clean &&
    (!target ||
      !confirm(
        t('仅清理已轮转的历史运行日志？', 'Delete rotated runtime logs only?') +
          ' ' +
          target.rotated_count +
          ' · ' +
          size(target.rotated_bytes),
      ))
  )
    return;
  loading.value = true;
  error.value = '';
  if (clean && target) {
    report.value = undefined;
    try {
      const result = await request<{ removed_bytes: number; failed: number }>('/api/admin/logs/cleanup', {
        method: 'POST',
        body: { scope: 'rotated', snapshot: target.snapshot },
      });
      toast(
        t('已清理 ', 'Removed ') +
          size(result.removed_bytes) +
          (result.failed ? t('，失败 ', ' · Failed ') + result.failed : ''),
        result.failed ? 'error' : 'success',
      );
    } catch (e) {
      error.value = errorText(e);
    }
  }
  try {
    report.value = await request<Usage>('/api/admin/logs/storage');
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}

// Sending the runtime retention with audit retention preserves distinct values on the server.
async function retention(save = false) {
  if (busy.value) return;
  busy.value = true;
  const body: Partial<RetentionSettings> = {};
  if (save && days.value && settings.value) {
    for (const k of Object.keys(days.value) as (keyof RetentionSettings)[]) {
      if (days.value[k] !== settings.value[k]) body[k] = days.value[k];
    }
    if (body.logRetentionDays != null) body.runtimeRetentionDays = days.value.runtimeRetentionDays;
  }
  try {
    const result = await request<{ settings: RetentionSettings }>(
      '/api/admin/settings',
      save ? { method: 'PUT', body } : {},
    );
    const { logRetentionDays, runtimeRetentionDays, accessRetentionDays } = result.settings;
    days.value = { logRetentionDays, runtimeRetentionDays, accessRetentionDays };
    settings.value = { ...days.value };
    if (save) toast(t('保存时长已更新', 'Retention saved'), 'success');
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}

// Serialize downloads so oversized archives cannot be requested by repeated clicks.
async function exportRuntime() {
  if (exporting.value) return;
  exporting.value = true;
  try {
    await archive(true);
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    exporting.value = false;
  }
}
onMounted(() => {
  void inventory();
  void retention();
});
</script>
<template>
  <section class="card stack">
    <header class="page-head">
      <div>
        <h2>{{ t('日志与缓存占用', 'Log storage & cache') }}</h2>
        <small class="muted">{{ t('磁盘与内存分开统计', 'Disk and memory usage are shown separately') }}</small>
      </div>
      <button class="btn" :disabled="loading" @click="inventory()">
        <RefreshCw />
        {{ t('检查占用', 'Check usage') }}
      </button>
    </header>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <div class="storage-grid" v-if="report">
      <div>
        <span class="muted">{{ t('运行日志', 'Runtime logs') }}</span>
        <h2>{{ size(report.active_bytes + report.rotated_bytes) }}</h2>
        <small>{{ t('历史文件', 'Rotated') }} × {{ report.rotated_count }} · {{ size(report.rotated_bytes) }}</small>
      </div>
      <div>
        <span class="muted">{{ t('记录占用', 'Records') }}</span>
        <h2>{{ size(report.audit_bytes + report.access_bytes) }}</h2>
        <small>
          {{ t('审计', 'Audit') }} {{ size(report.audit_bytes) }} · {{ t('访问', 'Access') }}
          {{ size(report.access_bytes) }}
        </small>
      </div>
      <div>
        <span class="muted">{{ t('内存缓存', 'In-memory cache') }}</span>
        <h2>{{ size(report.video_bytes + report.alas_bytes) }}</h2>
        <small>{{ t('投屏', 'Cast') }} {{ size(report.video_bytes) }} · ALAS {{ size(report.alas_bytes) }}</small>
      </div>
    </div>
    <div class="actions">
      <button class="btn" :disabled="exporting" @click="exportRuntime">
        <Download />
        {{ t('导出运行日志', 'Export runtime logs') }}
      </button>
      <button class="btn danger" :disabled="loading || !report?.rotated_count" @click="inventory(true)">
        <Trash2 />
        {{ t('清理历史运行日志', 'Delete rotated logs') }}
      </button>
    </div>
  </section>
  <section class="card stack">
    <h2>{{ t('日志保存时长', 'Retention') }}</h2>
    <template v-if="days">
      <div class="storage-grid">
        <label class="field">
          {{ t('审计日志', 'Audit logs') }}
          <Retention v-model="days.logRetentionDays" :disabled="busy" />
        </label>
        <label class="field">
          {{ t('运行日志', 'Runtime logs') }}
          <Retention v-model="days.runtimeRetentionDays" :disabled="busy" />
        </label>
        <label class="field">
          {{ t('访问记录', 'Access records') }}
          <Retention v-model="days.accessRetentionDays" :disabled="busy" />
        </label>
      </div>
      <button
        class="btn primary self-start"
        :disabled="busy || JSON.stringify(days) === JSON.stringify(settings)"
        @click="retention(true)"
      >
        {{ t('保存时长', 'Save retention') }}
      </button>
    </template>
    <button class="btn" v-else-if="!busy" @click="retention()">{{ t('重试', 'Retry') }}</button>
  </section>
  <Runtime area="logs" />
</template>
<style scoped>
.storage-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 12px; }
.storage-grid > div { padding: 14px; background: var(--bg); border-radius: 12px; }
.storage-grid h2 { font-size: 22px; margin: 4px 0; font-variant-numeric: tabular-nums; }
.storage-grid small { color: var(--muted); }
</style>

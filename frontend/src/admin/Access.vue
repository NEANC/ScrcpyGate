<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Download, RefreshCw } from '@lucide/vue';
import { request, saveFile } from '../api';
import { dateTime, errorText, t, toast } from '../app';
import Retention from './Retention.vue';
import { fileText } from './logfiles';

interface Row {
  id: number;
  ts: number;
  source_ip: string;
  method: string;
  route_template: string;
  path_sample: string;
  status: number;
  account: string;
  identity: string;
  [key: string]: unknown;
}
interface Records {
  items: Row[];
  enabled: boolean;
  retention_days: number;
  page: { has_more: boolean; next_before_id: number | null };
}
defineEmits<{ ban: [ip: string] }>();
const records = ref<Records>();
const query = ref({ source_ip: '', window: 86400, status_class: '', status: '', poll: false });
const enabled = ref(false);
const days = ref(7);
const busy = ref(false);
const failure = ref('');
let applied: Record<string, string | number> = {};

// A cursor must refer to the original time window even if the clock or input changes.
function filters() {
  const { source_ip, status_class, status, poll, window } = query.value;
  const end = Math.floor(Date.now() / 1000);
  return { source_ip, status_class, status, include_admin_poll: poll ? 1 : 0, from_ts: end - window, to_ts: end };
}

// Fetch successive records only after a successful first page.
async function load(more = false) {
  if (busy.value) return;
  busy.value = true;
  failure.value = '';
  const search = more ? applied : filters();
  try {
    const next = await request<Records>('/api/admin/access/records', {
      query: { ...search, limit: 50, before_id: more ? records.value?.page.next_before_id : null },
    });
    if (more && records.value) next.items = [...records.value.items, ...next.items];
    else {
      enabled.value = next.enabled;
      days.value = next.retention_days;
    }
    applied = search;
    records.value = next;
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Save only the preference the operator touched.
async function save() {
  if (busy.value || !records.value) return;
  busy.value = true;
  const current = records.value;
  try {
    const body = {
      accessLogEnabled: current.enabled !== enabled.value ? enabled.value : undefined,
      accessRetentionDays: current.retention_days !== days.value ? days.value : undefined,
    };
    await request('/api/admin/settings', { method: 'PUT', body });
    current.enabled = enabled.value;
    current.retention_days = days.value;
    toast(t('访问记录设置已保存', 'Access settings saved'), 'success');
  } catch (e) {
    enabled.value = current.enabled;
    days.value = current.retention_days;
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}

// Access exports are JSON envelopes even when the user chooses a CSV file.
async function exportRecords(format: 'csv' | 'json') {
  if (busy.value) return;
  busy.value = true;
  try {
    const result = await request<{ records: Row[]; truncated: boolean }>('/api/admin/access/export', {
      method: 'POST',
      body: filters(),
      timeout: 45000,
    });
    const keys = [
      'ts',
      'source_ip',
      'ip_version',
      'identity',
      'account',
      'method',
      'kind',
      'route_template',
      'path_sample',
      'status',
      'duration_ms',
      'decision',
      'request_id',
      'user_agent',
    ];
    const csv = format === 'csv';
    const content = csv ? fileText(result.records, 'csv', keys) : JSON.stringify(result, null, 2);
    saveFile(
      new Blob([content], { type: csv ? 'text/csv;charset=utf-8' : 'application/json' }),
      'scrcpygate-access.' + format,
    );
    if (result.truncated)
      toast(t('仅导出了最新记录，请缩小筛选范围。', 'Export limited to latest records. Narrow the range.'));
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}
onMounted(() => void load());
</script>
<template>
  <section class="card stack" :aria-busy="busy">
    <header class="page-head">
      <h2>{{ t('访问明细', 'Access details') }}</h2>
      <div class="actions">
        <button class="btn" :disabled="busy" @click="load()">
          <RefreshCw />
          {{ t('刷新', 'Refresh') }}
        </button>
        <button
          class="btn"
          v-for="fmt in ['csv', 'json'] as const"
          :key="fmt"
          :disabled="busy || !records"
          @click="exportRecords(fmt)"
        >
          <Download />
          {{ fmt.toUpperCase() }}
        </button>
      </div>
    </header>
    <div class="toolbar rounded-xl bg-surface p-3" v-if="records">
      <label class="toolbar">
        <input class="switch" type="checkbox" v-model="enabled" :disabled="busy" @change="save" />
        {{ t('记录日常访问明细', 'Collect access details') }}
      </label>
      <label class="toolbar">
        {{ t('保留时长', 'Retention') }}
        <Retention v-model="days" :disabled="busy" @change="save" />
      </label>
    </div>
    <form class="access-filters" @submit.prevent="load()">
      <label class="field">
        {{ t('来源 IP', 'Source IP') }}
        <input v-model.trim="query.source_ip" type="search" placeholder="IPv4 / IPv6" />
      </label>
      <label class="field">
        {{ t('时间范围', 'Time range') }}
        <select v-model="query.window">
          <option v-for="hours in [1, 6, 24, 168, 744]" :key="hours" :value="hours * 3600">
            {{ hours > 24 ? hours / 24 + t(' 天', ' days') : hours + t(' 小时', ' h') }}
          </option>
        </select>
      </label>
      <label class="field">
        {{ t('状态', 'Status') }}
        <select v-model="query.status_class">
          <option value="">{{ t('全部', 'All') }}</option>
          <option>4xx</option>
          <option>5xx</option>
        </select>
      </label>
      <label class="field">
        {{ t('状态码', 'HTTP code') }}
        <input type="number" min="100" max="599" v-model="query.status" />
      </label>
      <label class="toolbar min-h-9">
        <input type="checkbox" v-model="query.poll" />
        {{ t('含后台轮询', 'Include admin polls') }}
      </label>
      <button class="btn primary" :disabled="busy">{{ t('筛选', 'Filter') }}</button>
    </form>
    <p v-if="failure" role="alert" class="error">{{ failure }}</p>
    <template v-if="records">
      <div class="table-wrap security-list" v-if="records.items.length">
        <table>
          <thead>
            <tr>
              <th>{{ t('时间', 'Time') }}</th>
              <th>IP</th>
              <th>{{ t('请求', 'Request') }}</th>
              <th>{{ t('状态', 'Status') }}</th>
              <th>{{ t('用户', 'User') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in records.items" :key="r.id">
              <td>{{ dateTime(r.ts) }}</td>
              <td>{{ r.source_ip }}</td>
              <td class="wrap-anywhere" :data-label="t('请求', 'Request')">{{ r.method }} {{ r.route_template || r.path_sample }}</td>
              <td><span class="tag" :class="r.status >= 400 ? 'danger' : 'success'">{{ r.status }}</span></td>
              <td :data-label="t('用户', 'User')">
                {{ r.account || (r.identity === 'anonymous' ? t('未登录', 'Anonymous') : r.identity) }}
              </td>
              <td>
                <button class="btn danger whitespace-nowrap" @click="$emit('ban', r.source_ip)">
                  {{ t('封禁 IP', 'Ban IP') }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="empty">
        {{
          enabled
            ? t('当前筛选范围内没有访问记录', 'No records match these filters')
            : t('日常访问记录已关闭', 'Access logging is off')
        }}
      </p>
      <button class="btn self-center" v-if="records.page.has_more" :disabled="busy" name="more" @click="load(true)">
        {{ t('加载更多', 'Load more') }}
      </button>
    </template>
  </section>
</template>
<style scoped>
.access-filters {
  display: grid;
  grid-template-columns: minmax(160px, 2fr) repeat(3, minmax(94px, 1fr)) auto auto;
  align-items: end;
  gap: 10px;
}
@container (max-width: 830px) {
  .access-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Archive, Download, FilterX, ListFilter, RefreshCw, Search, ShieldCheck } from '@lucide/vue';
import { request, saveFile } from '../api';
import { dateTime, errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';
import { type Audit, label, tone } from './audit';
import AuditDetail from './AuditDetail.vue';
import LogStorage from './LogStorage.vue';
import { archive, copyRecord, fileText, timeRange, type Format } from './logfiles';

interface LogRow {
  raw: string;
  timestamp: string;
  severity: string;
  message: string;
  logger: string;
  event_name: string;
  attributes?: Record<string, string>;
}
interface Meta {
  file_id: string;
  next_end: number;
  dropped_records: number;
  file_active: boolean;
  file_configured: boolean;
  audit_queue: { ok: boolean };
}
interface Facets {
  actors: { id: string; username: string }[];
  devices: { id: string; name: string }[];
}
interface Result {
  logs: Audit[];
  page: { total: number; has_more: boolean; next_cursor: number | null };
}
interface Report {
  ok: boolean;
  checked: number;
  pruned_count?: number;
  error?: string;
}
const url = '/api/admin/logs';
const id = new URLSearchParams(location.search).get('event_id');
const tab = ref(!id && location.hash === '#maintenance' ? 'maintenance' : 'audit');
const isAudit = computed(() => tab.value === 'audit');
const tabs = computed(() => ({
  audit: t('安全审计', 'Audit'),
  runtime: t('运行日志', 'Runtime'),
  maintenance: t('日志维护', 'Log maintenance'),
}));
const categories = computed(() => ({
  login: t('登录', 'Sign-in'),
  authfail: t('认证失败', 'Failed authentication'),
  acct: t('账户', 'Account'),
  perm: t('权限', 'Permission'),
  dev: t('设备和投屏', 'Devices and casting'),
  quality: t('画质', 'Quality'),
  alas: 'ALAS',
  admin: t('管理', 'Administration'),
}));
const empty = {
  keyword: '',
  range: '1',
  from: '',
  to: '',
  device_id: '',
  actor: '',
  outcome: '',
  category: '',
  target: '',
  severity: '',
  source: '',
};
const search = ref({ audit: { ...empty }, runtime: { ...empty } });
const filter = computed(() => (isAudit.value ? search.value.audit : search.value.runtime));
const expanded = ref(false);
const activeFilters = computed(() => {
  const { actor, device_id, category, outcome, target, severity, source } = filter.value;
  return [actor, device_id, category, outcome, target, severity, source].filter(Boolean).length;
});
const records = ref<Audit[]>([]);
const facets = ref<Facets>();
const size = ref(0);
const next = ref<number | null>();
const event = ref<Audit>();
const raw = ref(false);
const wrap = ref(true);
const auto = ref(false);
const loading = ref(false);
const saving = ref(false);
const verifying = ref(false);
const failure = ref('');
const lastRead = ref(0);
const integrity = ref<Report>();
const verifiedAt = ref(0);
const format = ref<Format>('csv');
const segment = ref(0);
const segments = ref<number[]>([]);
const runtime = ref<LogRow[]>([]);
const meta = ref<Meta>();
const end = ref<number>();
const count = ref(100);
const index = ref(-1);
const copied = ref('');
let applied: Record<string, string | number> = {};
let clock: number;
let controller: AbortController | undefined;
let debounce: number;
const bounds = computed(() => {
  const q = filter.value;
  try {
    return timeRange(q.range, q.from, q.to);
  } catch {
    return undefined;
  }
});
const rows = computed(() =>
  runtime.value.map((r) => {
    const a = r.attributes ?? {};
    return {
      ...r,
      time: dateTime(r.timestamp),
      level: r.severity,
      source: r.logger || '—',
      summary: r.message || label('runtime', r.event_name),
      device: String(a.device_id || a.device || a.device_ref || a.deviceId || ''),
      user: String(a.username || a.user || a.user_id || a.userId || a.actor || ''),
    };
  }),
);
const visible = computed(() => {
  const q = search.value.runtime;
  const { from_ts, to_ts } = bounds.value ?? {};
  return rows.value.filter((row) => {
    const ts = Date.parse(row.timestamp) / 1000;
    return (
      (!q.keyword || row.raw.toLowerCase().includes(q.keyword.toLowerCase())) &&
      (!q.source || q.source === row.source) &&
      (!q.severity || q.severity === row.level) &&
      (!q.actor || q.actor === (row.user || 'none')) &&
      (!q.device_id || q.device_id === (row.device || 'none')) &&
      !(from_ts && ts < from_ts) &&
      !(to_ts && ts > to_ts)
    );
  });
});
const detail = computed(() => visible.value[index.value]);
const filters = computed(() => {
  const { range, from, to, source, severity, ...rest } = search.value.audit;
  return { ...rest, ...timeRange(range, from, to) };
});

// Preserve cursor and filter identity and never append a late response from an older request.
async function load(more = false, older = false) {
  clearTimeout(debounce);
  controller?.abort();
  if (tab.value === 'maintenance') {
    loading.value = false;
    return;
  }
  const { signal } = (controller = new AbortController());
  loading.value = true;
  failure.value = '';
  try {
    if (isAudit.value) {
      const q = more ? applied : filters.value;
      const result = await request<Result>(url, {
        signal,
        query: { ...q, limit: 100, before: more ? next.value : null },
      });
      if (signal.aborted) return;
      if (!more) size.value = result.page.total;
      applied = q;
      records.value = more ? [...records.value, ...result.logs] : result.logs;
      next.value = result.page.has_more ? result.page.next_cursor : null;
      if (!facets.value) facets.value = await request<Facets>(url + '/facets', { signal });
    } else {
      const cursor = older ? meta.value?.next_end : end.value;
      const result = await request<{ entries: LogRow[]; meta: Meta }>('/api/admin/runtime-logs', {
        signal,
        query: {
          lines: 2000,
          segment: segment.value,
          end: cursor,
          identity: cursor ? meta.value?.file_id : undefined,
        },
      });
      if (signal.aborted) return;
      runtime.value = result.entries;
      meta.value = result.meta;
      end.value = cursor;
      count.value = 100;
    }
    lastRead.value = Date.now() / 1000;
  } catch (e) {
    if (!signal.aborted) failure.value = errorText(e);
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}

// Query once per tab switch. Only the active log file uses automatic refresh.
function select(key: string) {
  if (tab.value === key) return;
  tab.value = key;
  index.value = -1;
  history.replaceState(null, '', '/logs' + (key === 'maintenance' ? '#maintenance' : ''));
  if (key === 'runtime') {
    request<{ segments: number[] }>(url + '/storage')
      .then((s) => (segments.value = s.segments))
      .catch((e) => toast(errorText(e), 'error'));
  }
  void load();
}

// Respect direct event links even when their date lies outside the listing window.
async function inspect(eventId: string) {
  try {
    event.value = (await request<{ event: Audit }>(url + '/' + encodeURIComponent(eventId))).event;
  } catch (e) {
    toast(errorText(e), 'error');
  }
}

// Keep the most recent integrity result available while exploring the records.
async function verify() {
  if (verifying.value) return;
  verifying.value = true;
  try {
    integrity.value = await request<Report>(url + '/integrity-check', { method: 'POST', body: {}, timeout: 60000 });
    verifiedAt.value = Date.now() / 1000;
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    verifying.value = false;
  }
}

// Compare record counts before creating an export, so a changed snapshot cannot look complete.
async function exportLogs(full = false) {
  if (saving.value || loading.value) return;
  saving.value = true;
  const audit = isAudit.value;
  const fmt = format.value;
  try {
    if (full) {
      await archive(false);
      return;
    }
    let result: object[] = visible.value;
    if (audit) {
      const body = { ...applied, format: 'json', all_time: applied.from_ts == null && applied.to_ts == null };
      if (applied.to_ts != null && applied.from_ts == null)
        throw new Error(t('请设置导出开始时间', 'Set the start time'));
      const { events, truncated } = await request<{ events: Audit[]; truncated: boolean }>(url + '/export', {
        method: 'POST',
        body,
        timeout: 45000,
      });
      if (truncated || events.length !== size.value)
        throw new Error(
          t(
            '记录已变化或过多，请刷新或缩小范围',
            'Records changed or exceeded the limit. Refresh or narrow your filters.',
          ),
        );
      result = events;
    }
    const fields = audit
      ? [
          'ts',
          'event_id',
          'username',
          'actor_role',
          'action',
          'target_type',
          'target_id',
          'outcome',
          'reason',
          'severity',
          'request_id',
          'source_ip',
          'detail',
          'metadata',
        ]
      : ['time', 'level', 'source', 'user', 'device', 'summary', 'raw'];
    const content = fileText(result, fmt, fields);
    saveFile(
      new Blob([content], {
        type: fmt === 'json' ? 'application/json' : 'text/' + (fmt === 'txt' ? 'plain' : 'csv') + ';charset=utf-8',
      }),
      'scrcpygate-' + (audit ? 'audit' : 'runtime') + '.' + fmt,
    );
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    saving.value = false;
  }
}

// A same-document deep link never remounts the Vue application.
function followHash() {
  select(location.hash === '#maintenance' ? 'maintenance' : 'audit');
}

watch(
  search,
  () => {
    count.value = 100;
    if (!isAudit.value) return;
    clearTimeout(debounce);
    debounce = window.setTimeout(() => void load(), 350);
  },
  { deep: true },
);
onMounted(() => {
  window.addEventListener('hashchange', followHash);
  void load();
  if (id) void inspect(id);
  clock = window.setInterval(() => {
    if (
      auto.value &&
      !document.hidden &&
      !loading.value &&
      !saving.value &&
      !event.value &&
      !detail.value &&
      (isAudit.value || (tab.value === 'runtime' && !end.value && !segment.value))
    )
      void load();
  }, 60000);
});
onBeforeUnmount(() => {
  window.removeEventListener('hashchange', followHash);
  controller?.abort();
  clearInterval(clock);
  clearTimeout(debounce);
});
</script>
<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>{{ t('日志审计', 'Logs & audit') }}</h1>
        <p>{{ t('运行日志与安全审计事件记录', 'Runtime logs and security audit events') }}</p>
      </div>
    </header>
    <nav class="tabs" :aria-label="t('日志视图切换', 'Log views')">
      <button v-for="(title, key) in tabs" :key="key" :aria-pressed="tab === key" :class="{ active: tab === key }" @click="select(key)">
        {{ title }}
        <span v-if="key !== 'maintenance'" class="count">
          {{ key === 'audit' ? (next === undefined ? '—' : size) : (meta ? runtime.length : '—') }}
        </span>
      </button>
    </nav>
    <section class="card stack">
      <header class="page-head">
        <div v-if="tab !== 'maintenance'">
          <h2>{{ t('运行日志与安全审计', 'Runtime logs & security audit') }}</h2>
          <small class="muted" v-if="lastRead">{{ t('上次刷新', 'Updated') }} · {{ dateTime(lastRead) }}</small>
        </div>
        <h2 v-else>{{ t('日志归档', 'Log archive') }}</h2>
        <div class="actions">
          <template v-if="tab !== 'maintenance'">
            <label class="toolbar">
              <input type="checkbox" class="switch" v-model="auto" />
              {{ t('每分钟刷新', 'Refresh every minute') }}
            </label>
            <button v-if="isAudit" class="btn" :disabled="verifying" @click="verify">
              <ShieldCheck />
              {{ t('检查完整性', 'Verify integrity') }}
            </button>
            <button class="btn" :disabled="loading" @click="load()">
              <RefreshCw :class="{ spin: loading }" />{{ t('刷新', 'Refresh') }}
            </button>
            <div class="toolbar">
              <select v-model="format" :aria-label="t('导出格式', 'Export format')">
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                <option value="txt">TXT</option>
              </select>
              <button class="btn primary" :disabled="loading || saving || !bounds || !!failure" @click="exportLogs()">
                <Download />
                {{ t('导出筛选结果', 'Export results') }}
              </button>
            </div>
          </template>
          <button class="btn" :disabled="saving || loading" @click="exportLogs(true)">
            <Archive />{{ t('导出完整日志', 'Export archive') }}
          </button>
        </div>
      </header>
      <template v-if="tab !== 'maintenance'">
        <div v-if="!isAudit" class="toolbar">
          <select
            :aria-label="t('日志文件', 'Log file')"
            v-model="segment"
            :disabled="loading"
            @change="
              end = undefined;
              load();
            "
          >
            <option :value="0">{{ t('当前文件', 'Active file') }}</option>
            <option v-for="n in segments" :key="n" :value="n">{{ t('历史文件', 'Rotated') }} · {{ n }}</option>
          </select>
          <button
            class="btn"
            :disabled="loading || !end"
            @click="
              end = undefined;
              load();
            "
          >
            {{ t('最新批次', 'Latest') }}
          </button>
          <button class="btn" :disabled="loading || !meta?.next_end" @click="load(false, true)">
            {{ t('更早批次', 'Older') }}
          </button>
          <small class="muted">
            {{ t('筛选和导出仅限本批，最多 2000 行', 'Filters and export apply to this batch of up to 2,000 lines') }}
          </small>
          <p
            class="error"
            v-if="meta && (meta.dropped_records || !meta.audit_queue.ok || (meta.file_configured && !meta.file_active))"
          >
            {{ t('日志写入异常，请检查存储和审计队列', 'Check log storage and audit queue') }}
          </p>
        </div>
        <div class="toolbar filterbar">
          <label class="keyword">
            <Search />
            <input
              type="search"
              :aria-label="t('搜索日志', 'Search logs')"
              :placeholder="isAudit ? t('搜索审计关键词', 'Search audit events') : t('搜索关键词', 'Search runtime logs')"
              v-model.trim="filter.keyword"
              @keydown.enter="load()"
            />
          </label>
          <select v-model="filter.range" :aria-label="t('时间范围', 'Time range')">
            <option value="today">{{ t('今天', 'Today') }}</option>
            <option value="1">{{ t('最近 24 小时', 'Last 24 hours') }}</option>
            <option value="7">{{ t('最近 7 天', 'Last 7 days') }}</option>
            <option value="30">{{ t('最近 30 天', 'Last 30 days') }}</option>
            <option value="all">{{ t('全部时间', 'All time') }}</option>
            <option value="custom">{{ t('自定义时间', 'Custom') }}</option>
          </select>
          <template v-if="filter.range === 'custom'">
            <input type="datetime-local" :aria-label="t('起始', 'From')" v-model="filter.from" />
            <input type="datetime-local" :aria-label="t('结束', 'Until')" v-model="filter.to" />
            <small v-if="!bounds" class="error">{{ t('请检查时间范围', 'Check date range') }}</small>
          </template>
          <button class="btn" :aria-expanded="expanded" aria-controls="extra-filters" @click="expanded = !expanded">
            <ListFilter />{{ t('更多筛选', 'More filters') }}
            <span v-if="activeFilters" class="count">{{ activeFilters }}</span>
          </button>
          <button class="btn" @click="Object.assign(filter, empty)">
            <FilterX />
            {{ t('清空条件', 'Clear filters') }}
          </button>
        </div>
        <div v-show="expanded" id="extra-filters">
          <div class="filter-grid" v-if="isAudit">
            <select v-model="filter.actor" :aria-label="t('用户', 'User')">
              <option value="">{{ t('全部用户', 'All users') }}</option>
              <option value="none">{{ t('未认证用户', 'Anonymous') }}</option>
              <option v-for="a in facets?.actors" :key="a.id" :value="a.id">{{ a.username }}</option>
            </select>
            <select v-model="filter.device_id" :aria-label="t('设备', 'Device')">
              <option value="">{{ t('全部设备', 'All devices') }}</option>
              <option v-for="d in facets?.devices" :key="d.id" :value="d.id">{{ d.name }}</option>
            </select>
            <select v-model="filter.category" :aria-label="t('分类', 'Category')">
              <option value="">{{ t('全部分类', 'All categories') }}</option>
              <option v-for="(name, key) in categories" :value="key" :key="key">{{ name }}</option>
            </select>
            <select v-model="filter.outcome" :aria-label="t('结果', 'Result')">
              <option value="">{{ t('全部结果', 'All outcomes') }}</option>
              <option v-for="o in ['success', 'fail', 'denied', 'blocked', 'timeout', 'cancelled']" :value="o" :key="o">
                {{ label('result', o) }}
              </option>
            </select>
            <input v-model.trim="filter.target" :placeholder="t('目标 ID', 'Target ID')" />
          </div>
          <div class="filter-grid" v-else>
            <select v-model="filter.severity" :aria-label="t('级别', 'Severity')">
              <option value="">{{ t('全部级别', 'All levels') }}</option>
              <option v-for="level in ['debug', 'info', 'warning', 'error', 'critical', 'unknown']" :key="level">
                {{ level }}
              </option>
            </select>
            <select
              v-for="[field, col, title] in [
                ['source', 'source', t('全部来源', 'All sources')],
                ['actor', 'user', t('全部用户', 'All users')],
                ['device_id', 'device', t('全部设备', 'All devices')],
              ] as const"
              :key="col"
              v-model="filter[field]"
              :aria-label="title"
            >
              <option value="">{{ title }}</option>
              <option v-for="value in new Set(rows.map((r) => r[col]))" :value="value || 'none'" :key="value">
                {{ value || t('无', 'None') }}
              </option>
            </select>
          </div>
        </div>
        <div class="toolbar ui-meta text-muted">
          <div class="actions">
            <b>{{ isAudit ? size : visible.length }} {{ t('条记录', 'records') }}</b>
            <template v-if="isAudit">
              <label class="toolbar">
                <input type="checkbox" v-model="raw" />
                {{ t('原始记录', 'Raw') }}
              </label>
              <label v-if="raw" class="toolbar">
                <input type="checkbox" v-model="wrap" />
                {{ t('自动换行', 'Wrap') }}
              </label>
            </template>
          </div>
        </div>
        <div v-if="isAudit && integrity" class="toolbar">
          <span class="tag" :class="integrity.ok ? 'success' : 'danger'">
            {{ integrity.ok ? t('通过', 'Passed') : t('未通过', 'Failed') }}
          </span>
          {{ dateTime(verifiedAt) }} · {{ t('已检查', 'Checked') }} {{ integrity.checked }} ·
          {{ t('已清理', 'Pruned') }} {{ integrity.pruned_count ?? '—' }}
          <span v-if="integrity.error" class="error">{{ integrity.error }}</span>
        </div>
        <div v-if="failure" role="alert" class="actions">
          <span class="error">{{ failure }}</span>
          <button class="btn" @click="load()">{{ t('重试', 'Retry') }}</button>
        </div>
        <div v-if="isAudit && raw" class="overflow-auto">
          <pre
            v-for="r in records"
            :key="r.event_id"
            class="ui-meta p-3 bg-surface rounded-lg"
            :class="{ 'whitespace-pre-wrap wrap-anywhere': wrap }"
            >{{ JSON.stringify(r) }}</pre>
        </div>
        <div v-else-if="isAudit && records.length" class="table-wrap">
          <table class="records">
            <thead>
              <tr>
                <th>{{ t('时间', 'Time') }}</th>
                <th>{{ t('操作', 'Action') }}</th>
                <th>{{ t('用户', 'User') }}</th>
                <th>{{ t('目标', 'Target') }}</th>
                <th>IP</th>
                <th>{{ t('结果', 'Outcome') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in records" :key="r.event_id" class="cursor-pointer" @click="event = r">
                <td class="when">{{ dateTime(r.ts) }}</td>
                <td class="what">
                  <button class="text-accent text-left">{{ label('action', r.action) }}</button>
                </td>
                <td class="who">{{ r.username || '—' }}</td>
                <td class="wrap-anywhere target">{{ r.target_id || '—' }}</td>
                <td class="ip">{{ r.source_ip }}</td>
                <td class="level">
                  <span class="tag" :class="tone(r.outcome)">{{ label('result', r.outcome) }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="!isAudit && visible.length" class="table-wrap">
          <table class="records">
            <thead>
              <tr>
                <th>{{ t('时间', 'Time') }}</th>
                <th>{{ t('级别', 'Level') }}</th>
                <th>{{ t('来源', 'Source') }}</th>
                <th>{{ t('详情', 'Detail') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(row, i) in visible.slice(0, count)"
                :key="i"
                @click="
                  index = i;
                  copied = '';
                "
                class="cursor-pointer"
              >
                <td class="when">{{ row.time }}</td>
                <td class="level">
                  <span class="tag" :class="tone(row.level)">{{ row.level }}</span>
                </td>
                <td class="who">{{ row.source }}</td>
                <td class="what">
                  <button class="text-left wrap-anywhere line-clamp-2">{{ row.summary }}</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="!loading && !failure && !(isAudit ? records : visible).length" class="empty">
          {{ t('没有匹配的记录', 'No matching entries') }}
        </p>
        <button
          class="btn self-center"
          name="more"
          :disabled="loading"
          v-if="isAudit ? next != null : visible.length > count"
          @click="isAudit ? load(true) : (count += 100)"
        >
          {{ t('加载更多', 'Load more') }}
        </button>
      </template>
    </section>
    <LogStorage v-if="tab === 'maintenance'" />
    <template v-else>
      <AuditDetail v-if="event" :item="event" @close="event = undefined" />
      <Dialog v-if="detail" :title="t('日志详情', 'Log entry')" wide @close="index = -1">
        <div class="stack">
          <p>
            {{ detail.time }} · {{ detail.level }} · {{ detail.source }} · {{ detail.device }}
            {{ detail.user }}
          </p>
          <pre class="m-0 rounded-lg bg-surface p-4 whitespace-pre-wrap wrap-anywhere ui-meta">{{ detail.raw }}</pre>
        </div>
        <template #footer>
          <small role="status">{{ copied }}</small>
          <button class="btn" @click="copyRecord(detail.raw).then((value) => (copied = value))">
            {{ t('复制', 'Copy') }}
          </button>
          <button
            class="btn"
            :disabled="index === 0"
            @click="
              index--;
              copied = '';
            "
          >
            {{ t('上一条', 'Previous') }}
          </button>
          <button
            class="btn"
            :disabled="index + 1 === visible.length"
            @click="
              index++;
              copied = '';
            "
          >
            {{ t('下一条', 'Next') }}
          </button>
        </template>
      </Dialog>
    </template>
  </div>
</template>
<style scoped>
.page { container-type: inline-size; }
.count { font-size: var(--ui-meta); font-weight: var(--ui-weight); border-radius: 1em; padding: 2px 7px; background: color-mix(in srgb, currentColor 10%, transparent); }
.filterbar { padding-top: 12px; border-top: 1px solid var(--border); gap: 8px; }
.keyword { position: relative; flex: 1 1 220px; min-width: 0; }
.keyword svg { position: absolute; top: 50%; left: 10px; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
.keyword input { width: 100%; padding-left: 36px; }
.filter-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); gap: 8px; }
.filter-grid > * { min-width: 0; }
@container (max-width: 700px) {
  .keyword { flex-basis: 100%; }
  .filterbar > select { flex: 1 1 auto; }
  .records,
  .records tbody {
    display: block;
    min-width: 0;
  }
  .records thead {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .records tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 4px 10px;
    padding: 14px 0;
    border-top: 1px solid var(--border);
  }
  .records td {
    padding: 0;
    border: none;
    overflow-wrap: anywhere;
  }
  .what {
    grid-row: 1;
    grid-column: 1;
    font-weight: var(--ui-weight);
  }
  .level {
    grid-row: 1;
    grid-column: 2;
    justify-self: end;
  }
  .when,
  .who,
  .ip,
  .target {
    font-size: var(--ui-meta);
    color: var(--muted);
  }
  .when {
    grid-row: 2;
    grid-column: 1;
  }
  .who {
    grid-row: 2;
    grid-column: 2;
    justify-self: end;
  }
  .ip {
    justify-self: end;
  }
}
</style>

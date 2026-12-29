<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Plus, RefreshCw } from '@lucide/vue';
import { ApiError, request } from '../api';
import { dateTime, errorText, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';

interface Ban {
  ip: string;
  active: boolean;
  reason: string;
  actor: string;
  created_ts: number;
  updated_ts: number;
  expires_ts: number;
  permanent: boolean;
  revoked_ts: number | null;
  remaining_seconds: number;
}
interface Page {
  items: Ban[];
  page: { has_more: boolean; offset: number; limit: number };
  counters: { active: number; permanent: number; created_today: number; events: number };
}
interface BanEvent {
  id: number;
  actor: string;
  action: string;
  ts: number;
}
const props = defineProps<{ ip?: string }>();
const url = '/api/admin/ip-bans';
const page = ref<Page>();
const showAll = ref(false);
const failure = ref('');
const busy = ref(false);
const edit = ref(false);
const fixed = ref('');
const ip = ref('');
const preset = ref('24h');
const minutes = ref(60);
const reason = ref('');
const problem = ref('');
const history = ref<{ ip: string; items: BanEvent[] }>();

// The list is authoritative after a ban, revocation or extension.
async function load(offset = 0) {
  if (busy.value) return;
  busy.value = true;
  failure.value = '';
  try {
    page.value = await request<Page>(url, { query: { limit: 50, offset, include_inactive: showAll.value ? 1 : 0 } });
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// A record opened from access history is bound to its original IP.
function open(target = '', note = '') {
  fixed.value = ip.value = target;
  reason.value = note;
  minutes.value = 60;
  preset.value = '24h';
  problem.value = '';
  edit.value = true;
}
onMounted(() => {
  if (props.ip) open(props.ip);
  void load();
});

// A second explicit decision is required after the server detects the caller's IP.
async function ban() {
  if (busy.value) return;
  busy.value = true;
  problem.value = '';
  const body = {
    ip: ip.value,
    reason: reason.value,
    ...(preset.value === 'custom' ? { seconds: minutes.value * 60 } : { preset: preset.value }),
  };
  try {
    try {
      await request(url, { method: 'POST', body });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409 && e.code === 'self_ban_confirmation_required')) throw e;
      if (
        !confirm(
          t(
            '这是你当前的 IP，封禁后将立即断开。仍要继续吗？',
            'This bans your current IP and disconnects you. Continue?',
          ),
        )
      )
        return;
      await request(url, { method: 'POST', body: { ...body, confirmSelfBan: true } });
    }
    edit.value = false;
    toast(t('封禁已更新', 'IP ban updated'), 'success');
  } catch (e) {
    problem.value = errorText(e);
    return;
  } finally {
    busy.value = false;
  }
  await load();
}

// Remove the specific server-side ban after confirmation.
async function lift(target: string) {
  if (busy.value || !confirm(t('解除封禁', 'Unban') + ' ' + target + '?')) return;
  busy.value = true;
  try {
    await request(url + '/' + encodeURIComponent(target), { method: 'DELETE' });
  } catch (e) {
    toast(errorText(e), 'error');
    return;
  } finally {
    busy.value = false;
  }
  await load();
}

// Only display history for the IP selected by the operator.
async function events(target: string) {
  if (busy.value) return;
  busy.value = true;
  try {
    const { items } = await request<{ items: BanEvent[] }>(url + '/' + encodeURIComponent(target) + '/events', {
      query: { limit: 50 },
    });
    history.value = { ip: target, items };
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="card stack">
    <header class="page-head">
      <div>
        <h2>{{ t('IP 封禁', 'IP bans') }}</h2>
      </div>
      <div class="actions">
        <label class="toolbar">
          <input type="checkbox" v-model="showAll" :disabled="busy" @change="load()" />
          {{ t('包含已失效', 'Include inactive') }}
        </label>
        <button class="btn" :disabled="busy" @click="load()">
          <RefreshCw />
          {{ t('刷新', 'Refresh') }}
        </button>
        <button class="btn primary" :disabled="busy" @click="open()">
          <Plus />
          {{ t('封禁 IP', 'Ban IP') }}
        </button>
      </div>
    </header>
    <dl v-if="page" class="grid grid-cols-2 md:grid-cols-4 gap-2">
      <div v-for="[title, count] in [
        [t('生效中', 'Active'), page.counters.active],
        [t('永久', 'Permanent'), page.counters.permanent],
        [t('今日新增', 'Today'), page.counters.created_today],
        [t('事件', 'Events'), page.counters.events],
      ]" :key="title" class="rounded-xl bg-surface p-3">
        <dt class="ui-meta text-muted">{{ title }}</dt>
        <dd class="text-xl font-semibold tabular-nums">{{ count }}</dd>
      </div>
    </dl>
    <p v-if="failure" role="alert" class="error">{{ failure }}</p>
    <template v-if="page">
      <div class="table-wrap security-list" v-if="page.items.length">
        <table>
          <thead>
            <tr>
              <th>IP</th>
              <th>{{ t('到期时间', 'Expiry') }}</th>
              <th>{{ t('原因', 'Reason') }}</th>
              <th>{{ t('操作人', 'Actor') }}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in page.items" :key="row.ip">
              <td>{{ row.ip }}</td>
              <td>
                {{ row.permanent ? t('永久', 'Permanent') : dateTime(row.expires_ts) }}
                <small class="block text-muted">
                  {{
                    !row.active
                      ? row.revoked_ts
                        ? t('已解除', 'Revoked')
                        : t('已到期', 'Expired')
                      : row.permanent
                        ? t('生效中', 'Active')
                        : t('剩余 ', 'Remaining ') + Math.ceil(row.remaining_seconds / 60) + t(' 分钟', ' min')
                  }}
                </small>
              </td>
              <td class="wrap-anywhere" :data-label="t('原因', 'Reason')">{{ row.reason || '—' }}</td>
              <td :data-label="t('操作人', 'Actor')" :title="dateTime(row.created_ts)">
                {{ row.actor }}
                <small class="block text-muted">{{ dateTime(row.updated_ts) }}</small>
              </td>
              <td>
                <div class="flex flex-wrap gap-2 whitespace-nowrap justify-end">
                  <button class="btn" :disabled="busy" @click="events(row.ip)">
                    {{ t('事件', 'Events') }}
                  </button>
                  <button class="btn" :disabled="busy" @click="open(row.ip, row.reason)">
                    {{ t('改期', 'Change') }}
                  </button>
                  <button v-if="row.active" class="btn danger" :disabled="busy" @click="lift(row.ip)">
                    {{ t('解除', 'Lift') }}
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="empty">{{ t('没有匹配的封禁记录', 'No matching bans') }}</p>
      <div class="actions justify-end" v-if="page.page.offset || page.page.has_more">
        <button class="btn" :disabled="busy || !page.page.offset" @click="load(page.page.offset - page.page.limit)">
          {{ t('上一页', 'Previous') }}
        </button>
        {{ 1 + page.page.offset / page.page.limit }}
        <button class="btn" :disabled="busy || !page.page.has_more" @click="load(page.page.offset + page.page.limit)">
          {{ t('下一页', 'Next') }}
        </button>
      </div>
    </template>
    <Dialog v-if="edit" :locked="busy" :title="t('封禁 IP', 'Ban IP')" @close="edit = false">
      <form class="stack" @submit.prevent="ban">
        <label class="field">
          IP
          <input required v-model.trim="ip" :readonly="!!fixed" placeholder="IPv4 / IPv6" />
        </label>
        <label class="field">
          {{ t('封禁时长', 'Duration') }}
          <select v-model="preset">
            <option v-for="p in ['15m', '1h', '24h', '7d']" :key="p">{{ p }}</option>
            <option value="permanent">{{ t('永久', 'Permanent') }}</option>
            <option value="custom">{{ t('自定义', 'Custom') }}</option>
          </select>
        </label>
        <label v-if="preset === 'custom'" class="field">
          {{ t('分钟', 'Minutes') }}
          <input required type="number" min="1" max="525600" v-model.number="minutes" />
        </label>
        <label class="field">
          {{ t('原因', 'Reason') }}
          <input maxlength="200" v-model.trim="reason" />
        </label>
        <p class="muted">
          {{ t('封禁将立即断开此 IP 的活动连接。', 'Active connections from this address will be disconnected.') }}
        </p>
        <p v-if="problem" role="alert" class="error">{{ problem }}</p>
        <button class="btn danger" :disabled="busy">{{ t('确认封禁', 'Confirm ban') }}</button>
      </form>
    </Dialog>
    <Dialog v-if="history" :title="history.ip" @close="history = undefined">
      <p v-for="h in history.items" :key="h.id">{{ dateTime(h.ts) }} · {{ h.action }} · {{ h.actor }}</p>
      <p v-if="!history.items.length" class="empty">{{ t('暂无事件', 'No events') }}</p>
    </Dialog>
  </section>
</template>

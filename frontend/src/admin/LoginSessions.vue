<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RefreshCw } from '@lucide/vue';
import { request } from '../api';
import { dateTime, errorText, t, toast } from '../app';

interface Login {
  id: string;
  username: string;
  current: boolean;
  device_id?: string;
  client_ip: string;
  user_agent: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}
const url = '/api/admin/login-sessions';
const sessions = ref<Login[]>([]);
const busy = ref(false);
const failure = ref('');
const groups = computed(() => {
  const rows = new Map<string, Login[]>();
  for (const login of sessions.value) {
    const key = JSON.stringify([login.username, login.device_id || [login.client_ip, login.user_agent]]);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key)!.push(login);
  }
  return Array.from(rows, ([key, items]) => ({
    key,
    items,
    latest: items[0],
    ips: [...new Set(items.map((i) => i.client_ip))].join(', '),
    others: items.filter((i) => !i.current),
  }));
});

// Fetch the administrative inventory independently of the current account's sessions.
async function refresh() {
  if (busy.value) return;
  busy.value = true;
  failure.value = '';
  try {
    sessions.value = (await request<{ sessions: Login[] }>(url)).sessions;
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Refresh on partial failure so already revoked sessions are removed from the list.
async function revoke(others: Login[]) {
  if (
    busy.value ||
    !others.length ||
    !confirm(t('结束这些登录会话？', 'End these sign-ins?') + ' ' + others[0].username + ' × ' + others.length)
  )
    return;
  busy.value = true;
  try {
    for (const login of others) await request(url + '/' + encodeURIComponent(login.id), { method: 'DELETE' });
    toast(t('登录会话已结束', 'Sessions ended'), 'success');
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
    await refresh();
  }
}
onMounted(refresh);
</script>
<template>
  <section class="card stack">
    <header class="page-head">
      <h2>{{ t('登录会话', 'Login sessions') }} · {{ sessions.length }}</h2>
      <button class="btn" :disabled="busy" @click="refresh">
        <RefreshCw />
        {{ t('刷新', 'Refresh') }}
      </button>
    </header>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <div class="table-wrap security-list" v-if="groups.length">
      <table>
        <thead>
          <tr>
            <th>{{ t('用户', 'User') }}</th>
            <th>{{ t('设备与来源', 'Device and IP') }}</th>
            <th>{{ t('最后活动', 'Last active') }}</th>
            <th>{{ t('到期时间', 'Expires') }}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          <tr v-for="group in groups" :key="group.key">
            <td>
              <b>{{ group.latest.username }}</b>
              × {{ group.items.length }}
              <span class="tag" v-if="group.items.length !== group.others.length">
                {{ t('当前', 'Current') }}
              </span>
            </td>
            <td>
              {{ group.ips }}
              <small class="block max-w-xs truncate text-muted" :title="group.latest.user_agent">
                {{ group.latest.user_agent }}
              </small>
            </td>
            <td :data-label="t('最后活动', 'Last active')" :title="t('登录时间 ', 'Signed in ') + dateTime(group.latest.created_at)">
              {{ dateTime(group.latest.last_seen_at) }}
            </td>
            <td :data-label="t('到期时间', 'Expires')">{{ dateTime(group.latest.expires_at) }}</td>
            <td>
              <button
                class="btn danger whitespace-nowrap"
                v-if="group.others.length"
                :disabled="busy"
                @click="revoke(group.others)"
              >
                {{ t('踢出', 'End sessions') }} ({{ group.others.length }})
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else-if="!busy && !failure" class="empty">{{ t('暂无登录会话', 'No sign-ins') }}</p>
  </section>
</template>

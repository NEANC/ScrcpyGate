<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { Activity, ArrowUpRight, Ban, Monitor, ScrollText, ShieldCheck } from '@lucide/vue';
import { t } from '../app';
import Access from './Access.vue';
import Bans from './Bans.vue';
import Guard from './Guard.vue';
import LoginSessions from './LoginSessions.vue';
import Runtime from '../settings/Runtime.vue';

const icons = { access: Activity, bans: Ban, login: ShieldCheck, sessions: Monitor };
const tabs = computed<Record<string, string>>(() => ({
  access: t('访问记录', 'Access records'),
  bans: t('IP 封禁', 'IP bans'),
  login: t('登录保护', 'Login protection'),
  sessions: t('登录与会话', 'Login sessions'),
}));
const aliases: Record<string, string> = { 'access-log': 'access', 'ip-ban': 'bans', 'login-protection': 'login' };
const selected = ref('');
const ip = ref('');
const visited = ref(new Set<string>());

// Retain drafts across sections while deferring inactive data requests.
function navigate() {
  const hash = location.hash.slice(1);
  const next = aliases[hash] ?? hash;
  selected.value = Object.hasOwn(tabs.value, next) ? next : 'access';
  visited.value.add(selected.value);
  if (selected.value !== 'bans') ip.value = '';
}
navigate();
window.addEventListener('hashchange', navigate);
onBeforeUnmount(() => window.removeEventListener('hashchange', navigate));

// Cross-link without placing the source IP into browser history.
function openBan(address: string) {
  ip.value = address;
  location.hash = 'bans';
}
</script>
<template>
  <div class="page security">
    <header class="page-head">
      <div>
        <h1>{{ t('安全机制', 'Security') }}</h1>
        <p>{{ t('查看访问情况，管理来源限制与登录保护。', 'Review access, manage IP restrictions and protect sign-ins.') }}</p>
      </div>
      <a class="btn" href="/logs"><ScrollText />{{ t('操作审计', 'Audit log') }}<ArrowUpRight /></a>
    </header>
    <nav class="tabs" :aria-label="t('安全机制', 'Security')">
      <a
        v-for="(title, key) in tabs"
        :key="key"
        :href="'#' + key"
        :aria-current="selected === key ? 'page' : undefined"
        class="inline-flex flex-none items-center gap-2"
        :class="{ active: selected === key }"
      >
        <component :is="icons[key as keyof typeof icons]" />{{ title }}
      </a>
    </nav>
    <Access v-if="visited.has('access')" v-show="selected === 'access'" @ban="openBan" />
    <Bans v-if="selected === 'bans'" :ip="ip" />
    <div v-if="visited.has('login')" v-show="selected === 'login'" class="stack"><Guard /></div>
    <div v-if="visited.has('sessions')" v-show="selected === 'sessions'" class="stack">
      <LoginSessions />
      <Runtime area="security" />
    </div>
  </div>
</template>
<style scoped>
.security { container-type: inline-size; }
@container (max-width: 720px) {
  .tabs svg { display: none; }
  .security :deep(.security-list :is(table, tbody)) { display: block; min-width: 0; }
  .security :deep(.security-list thead) { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  .security :deep(.security-list tr) {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px 12px;
    align-items: center;
    border-top: 1px solid var(--border);
    padding: 12px 0;
  }
  .security :deep(.security-list td) { padding: 0; border: none; overflow-wrap: anywhere; white-space: normal; }
  .security :deep(.security-list td:last-child) { grid-column: 1 / -1; text-align: right; }
  .security :deep(.security-list [data-label]::before) { content: attr(data-label); display: block; color: var(--muted); font-size: var(--ui-meta); }
}
</style>

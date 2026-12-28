<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { t } from '../app';
import Access from './Access.vue';
import Bans from './Bans.vue';
import Guard from './Guard.vue';
import LoginSessions from './LoginSessions.vue';
import Runtime from '../settings/Runtime.vue';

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
  <div class="page">
    <h1>{{ t('安全机制', 'Security') }}</h1>
    <nav class="tabs" :aria-label="t('安全机制', 'Security')">
      <a
        v-for="(title, key) in tabs"
        :key="key"
        :href="'#' + key"
        :aria-current="selected === key ? 'page' : undefined"
        class="flex-none py-2.5 text-muted font-medium"
        :class="{ current: selected === key }"
      >
        {{ title }}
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
.current {
  color: var(--primary);
  border-bottom: 2px solid currentColor;
}
</style>

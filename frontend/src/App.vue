<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watchEffect, type Component } from 'vue';
import { AlertTriangle, CheckCircle2, Info, LoaderCircle } from '@lucide/vue';
import { admin, login } from './navigation';
import { dateTime, errorText, flash, nativeClient, preference, refreshSession, returnToLogin, session, site, syncPreferences, t } from './app';
import { startPresence } from './presence';
import { resumeWatch, stopWatch, watchWarning } from './media/watch';
import Account from './components/Account.vue';
import Dialog from './components/Dialog.vue';
import AdminShell from './components/AdminShell.vue';

const modules = import.meta.glob<{ default: Component }>([
  './auth/Login.vue',
  './mirror/Mirror.vue',
  './resources/{Users,Alas,Devices}.vue',
  './settings/{Site,MirrorAdmin,Quality}.vue',
  './admin/{Dashboard,Push,Logs,Security}.vue',
]);
const path = login ? 'auth/Login' : (admin?.view ?? 'mirror/Mirror');
const view = defineAsyncComponent({
  loader: () => modules['./' + path + '.vue'](),
  onError(error, _retry, fail) {
    failure.value = errorText(error);
    fail();
  },
});
const ready = ref(login);
const failure = ref('');
const account = ref(false);
const expiry = ref('');
let disconnect: (() => void) | undefined;
let active = true;
let loading = false;
syncPreferences();

const client = nativeClient();
if (client) {
  watchEffect(() => {
    client.admin = !login && ready.value && session.is_active && session.is_admin && !session.must_change_password;
  }, { flush: 'sync' });
}

// Keep the tab's deadline visible when the viewer is in the background.
const countdown = computed(() => {
  const value = watchWarning.value;
  if (!value) return '';
  const labels = {
    idle: t('长时间未操作', 'Idle'),
    hidden: t('页面处于后台', 'Background tab'),
    blur: t('窗口未激活', 'Window inactive'),
    control: t('即将释放控制权', 'Control expires'),
    limit: t('即将达到投屏时限', 'Viewing limit'),
  };
  return labels[value.mode] + ' · ' + value.seconds + t(' 秒', ' s');
});

watchEffect(() => {
  document.title =
    (countdown.value || admin?.title() || (login ? t('登录', 'Sign in') : t('投屏工作台', 'Cast'))) +
    ' · ' +
    site.title;
});

// Mark a notice seen only when acknowledged, once per account, expiry and local day.
function acknowledge() {
  preference(expiry.value, '1');
  expiry.value = '';
}
const expired = computed(() => session.expiration_state === 'expired');

// Do not open any privileged view or socket until the current session is verified.
async function initialize() {
  if (failure.value && ready.value) {
    location.reload();
    return;
  }
  if (login || loading || !active) return;
  loading = true;
  failure.value = '';
  try {
    await refreshSession();
    if (!active) return;
    if (admin && (!session.is_admin || !session.is_active || session.must_change_password)) {
      location.replace('/mirror');
      return;
    }
    ready.value = true;
    if (session.must_change_password) return;
    disconnect ??= startPresence();
    const date = new Date().toLocaleDateString('sv-SE');
    const key = 'scrcpygate-expiry-notice:' + session.username + ':' + session.expires_at + ':' + date;
    if ((expired.value || session.expiration_state === 'expiring') && !preference(key)) expiry.value = key;
    else {
      const showAccount = session.oidc_enabled && new URLSearchParams(location.search).get('account') === '1';
      if (showAccount) history.replaceState(null, '', location.pathname);
      account.value = !!showAccount || session.password_reminder_pending;
    }
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    loading = false;
  }
}

// Drop all operational views before the tab is persisted or its session is revoked.
function hide() {
  active = false;
  disconnect?.();
  disconnect = undefined;
  ready.value = login;
}
// The login form handles failed sign-in requests locally.
function invalid() {
  if (login || !active) return;
  hide();
  returnToLogin();
}
// Reverify membership and CSRF after the browser restores a frozen tab.
function restore(event: PageTransitionEvent) {
  if (event.persisted) {
    active = true;
    void initialize();
  }
}
onMounted(() => {
  document.addEventListener('scrcpygate:auth-invalid', invalid);
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', restore);
  void initialize();
});
onBeforeUnmount(() => {
  hide();
  window.removeEventListener('pagehide', hide);
  window.removeEventListener('pageshow', restore);
  document.removeEventListener('scrcpygate:auth-invalid', invalid);
});
</script>
<template>
  <div v-if="failure" class="empty stack" role="alert">
    {{ failure }}
    <div>
      <button class="btn" @click="initialize">{{ t('重试', 'Retry') }}</button>
    </div>
  </div>
  <div v-else-if="!ready" class="empty">
    <LoaderCircle class="spin" />
    {{ t('加载中…', 'Loading…') }}
  </div>
  <template v-else>
    <Account v-if="session.must_change_password || account" @close="account = false" />
    <template v-if="!session.must_change_password">
      <AdminShell v-if="admin" @account="account = true"><component :is="view" /></AdminShell>
      <component v-else :is="view" />
      <Dialog
        v-if="expiry"
        :title="expired ? t('账户已到期', 'Account expired') : t('账户即将到期', 'Account expiring soon')"
        @close="acknowledge"
      >
        <p>{{ t('到期时间', 'Expires') }} · {{ dateTime(session.expires_at) }}</p>
        <p>{{ t('请联系管理员续期。', 'Contact an administrator to renew access.') }}</p>
        <template #footer>
          <button class="btn primary" @click="acknowledge">{{ t('知道了', 'Got it') }}</button>
        </template>
      </Dialog>
    </template>
  </template>
  <div v-if="watchWarning" data-countdown role="alert" class="flash">
    <AlertTriangle />
    {{ countdown }}
    <button v-if="watchWarning.mode === 'idle'" class="underline" @click="resumeWatch()">
      {{ t('继续观看', 'Keep watching') }}
    </button>
    <button v-if="watchWarning.mode !== 'control'" class="underline" @click="stopWatch()">
      {{ t('停止观看', 'Stop watching') }}
    </button>
  </div>
  <div v-else-if="flash" class="flash" role="status" :class="flash.tone">
    <component :is="flash.tone === 'error' ? AlertTriangle : flash.tone === 'success' ? CheckCircle2 : Info" />
    {{ flash.message }}
  </div>
</template>
<style scoped>
.flash {
  position: fixed;
  bottom: 28px;
  left: 50%;
  transform: translateX(-50%);
  border-radius: 12px;
  box-shadow: 0 8px 40px #0a163531;
  padding: 13px 18px;
  display: flex;
  align-items: center;
  gap: 10px;
  z-index: 10000;
  background: #15243f;
  color: #fff;
  max-width: calc(100vw - 30px);
  width: max-content;
  overflow-wrap: anywhere;
}
.flash.error {
  background: #aa2c3e;
}
.flash.success {
  background: #116b52;
}
</style>
<style>
@layer theme, base, components, utilities;
@import 'tailwindcss/theme.css' layer(theme);
@import 'tailwindcss/utilities.css' layer(utilities) source(none);
@source "./**/*.{ts,vue}";
@custom-variant dark (&:where(.dark, .dark *));
@theme inline {
  --color-panel: var(--panel);
  --color-muted: var(--muted);
  --color-ink: var(--text);
  --color-accent: var(--primary);
  --color-surface: var(--bg);
  --color-line: var(--border);
}
:root {
  --ui-font: 13px;
  --ui-meta: 12px;
  --ui-weight: 600;
  --ui-title: 24px;
  --ui-section: 16px;
  color-scheme: light;
  --bg: #f7f7fa;
  --panel: #fff;
  --text: #1d1d1f;
  --muted: #636366;
  --border: #e5e5ea;
  --primary: #0064d6;
  --solid: #0064d6;
  --blue: #007aff;
  --soft: #e1efff;
  --segment: #ececf0;
  --success: #137547;
  --danger: #bd2530;
  --warning: #945907;
  --hover: #f2f2f5;
  --inverse: #fff;
  --shadow: 0 1px 2px #00000006;
  --radius: 14px;
}
:root.dark {
  color-scheme: dark;
  --bg: #111113;
  --panel: #1c1c1e;
  --text: #f5f5f7;
  --muted: #aeaeb2;
  --border: #38383a;
  --primary: #6bb3ff;
  --blue: #409cff;
  --soft: #193859;
  --segment: #323235;
  --success: #57d993;
  --danger: #ff8380;
  --warning: #f4bd61;
  --hover: #2c2c2e;
}
* {
  box-sizing: border-box;
}
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font:
    14px/1.5 -apple-system,
    BlinkMacSystemFont,
    'Segoe UI',
    'PingFang SC',
    'Microsoft YaHei',
    sans-serif;
  -webkit-font-smoothing: antialiased;
}
[hidden] {
  display: none !important;
}
body:has(dialog[open]) {
  overflow: hidden;
}
button,
input,
textarea,
select {
  font: inherit;
  color: inherit;
  min-width: 0;
}
button {
  background: none;
  border: 0;
  cursor: pointer;
  padding: 0;
}
button,
a,
input,
select,
textarea {
  touch-action: manipulation;
}
a {
  text-decoration: none;
  color: var(--primary);
}
a:hover {
  text-decoration: underline;
}
button:disabled,
input:disabled,
textarea:disabled,
select:disabled {
  opacity: 0.54;
  cursor: not-allowed;
}
input:not([type='checkbox'], [type='radio'], [type='range'], [type='color']),
select,
textarea {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 11px;
  min-height: 38px;
  width: 100%;
  transition:
    border-color 0.15s,
    box-shadow 0.15s;
}
input::placeholder,
textarea::placeholder {
  color: color-mix(in srgb, var(--muted) 82%, var(--panel));
}
input[type='checkbox'],
input[type='radio'] {
  width: 16px;
  height: 16px;
  margin: 0;
  cursor: pointer;
  flex: none;
}
input,
select {
  accent-color: var(--primary);
}
textarea {
  resize: vertical;
}
:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 3px;
}
input:not([type='checkbox'], [type='radio'], [type='range']):focus-visible,
select:focus-visible,
textarea:focus-visible {
  outline: 0;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--soft);
}
input.switch {
  appearance: none;
  width: 36px;
  height: 21px;
  padding: 3px;
  background: var(--muted);
  border-radius: 20px;
  transition: background 0.2s;
}
input.switch::after {
  content: '';
  display: block;
  border-radius: 50%;
  width: 15px;
  height: 15px;
  background: #fff;
  transition: transform 0.2s;
}
input.switch:checked {
  background: var(--solid);
}
input.switch:checked::after {
  transform: translateX(15px);
}
h1,
h2,
h3,
h4,
p {
  margin: 0;
}
h1,
h2,
h3,
h4 {
  line-height: 1.35;
  letter-spacing: -0.025em;
  font-weight: 650;
}
h1 {
  font-size: 25px;
}
h2,
h3 {
  font-size: var(--ui-section);
}
small,
.ui-meta {
  font-size: var(--ui-meta);
}
svg.lucide {
  width: 18px;
  height: 18px;
  stroke-width: 1.8;
  flex: none;
  vertical-align: middle;
}
.page,
dialog,
.console {
  --control-weight: var(--ui-weight);
}
:where(.page, dialog) :is(strong, b),
h2,
h3 {
  font-weight: var(--ui-weight);
}
.page,
.stack {
  @apply flex flex-col gap-4.5 min-w-0;
}
.page {
  max-width: 1600px;
  margin: 0 auto;
  gap: 18px;
  font-size: var(--ui-font);
}
.page h1 {
  font-size: var(--ui-title);
}
.page .btn {
  border-radius: 9px;
  min-height: 34px;
  padding: 6px 11px;
}
.page-head,
.toolbar,
.actions {
  @apply flex items-center flex-wrap gap-2.5;
}
.page-head {
  justify-content: space-between;
  gap: 14px;
}
.page-head p {
  color: var(--muted);
  margin-top: 6px;
}
.card {
  padding: 18px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  min-width: 0;
}
.field {
  @apply flex flex-col gap-1.75 min-w-0;
  font-weight: var(--control-weight, 550);
  font-size: var(--ui-font);
}
.field input,
.field select,
.field textarea,
.field small,
.field .muted {
  font-weight: 400;
}
.form-grid {
  @apply grid grid-cols-2 gap-4;
}
.toolbar > input:not([type='checkbox']):not([type='radio']),
.toolbar > select {
  width: auto;
  max-width: 100%;
}
.muted {
  color: var(--muted);
}
.error {
  color: var(--danger);
  overflow-wrap: anywhere;
}
.empty {
  @apply text-center text-muted py-11 px-4.5;
}
.btn {
  @apply inline-flex items-center justify-center gap-1.75;
  border: 1px solid var(--border);
  border-radius: 8px;
  min-height: 36px;
  padding: 7px 13px;
  font-weight: var(--control-weight, 550);
  font-size: var(--ui-font);
  line-height: 1.45;
  cursor: pointer;
  background: var(--panel);
  color: var(--text);
  text-decoration: none;
  transition:
    background 0.15s,
    border-color 0.15s,
    filter 0.15s;
}
.btn:hover:not(:disabled) {
  background: var(--hover);
  text-decoration: none;
  border-color: color-mix(in srgb, var(--primary) 32%, var(--border));
}
.btn.primary {
  background: var(--solid);
  border-color: transparent;
  color: white;
  box-shadow: 0 2px 3px #194dca1a;
}
.btn.primary:hover:not(:disabled) {
  background: var(--solid);
  filter: brightness(1.08);
}
.btn.danger {
  color: var(--danger);
}
.btn.danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 8%, var(--panel));
  border-color: var(--danger);
}
.btn.icon {
  padding: 6px;
  width: 36px;
  flex: none;
  color: var(--muted);
}
.tabs {
  display: inline-flex;
  max-width: 100%;
  align-self: flex-start;
  gap: 3px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  overflow-x: auto;
  scrollbar-width: thin;
}
.tabs > :is(button, a) {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  font-size: var(--ui-font);
  padding: 7px 12px;
  border-radius: 8px;
  font-weight: var(--ui-weight);
  white-space: nowrap;
  color: var(--text);
  text-decoration: none;
}
.tabs > :is(button, a):hover {
  background: var(--hover);
}
.tabs > :is(.active, [aria-pressed='true'], [aria-current='page']) {
  color: var(--primary);
  background: var(--soft);
}
.table-wrap {
  @apply overflow-auto max-w-full min-w-0;
}
table {
  font-size: var(--ui-font);
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
  text-align: left;
}
th,
td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
th {
  color: var(--muted);
  font-size: var(--ui-meta);
  font-weight: var(--ui-weight);
  white-space: nowrap;
  background: var(--bg);
}
tr:last-child td {
  border-bottom: none;
}
tbody tr:hover {
  background: var(--hover);
}
.tag {
  @apply inline-flex items-center gap-1.25;
  padding: 3px 8px;
  border-radius: 6px;
  font-size: var(--ui-meta);
  line-height: 1.5;
  font-weight: var(--ui-weight);
  color: var(--primary);
  background: var(--soft);
}
.tag.success {
  color: var(--success);
  background: color-mix(in srgb, var(--success) 10%, var(--panel));
}
.tag.danger {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 10%, var(--panel));
}
.tag.warning {
  color: var(--warning);
  background: color-mix(in srgb, var(--warning) 10%, var(--panel));
}
.spin {
  animation: rotate 0.9s linear infinite;
}
@keyframes rotate {
  to {
    transform: rotate(360deg);
  }
}
@media (max-width: 700px) {
  .tabs { flex-wrap: wrap; }
  .tabs > :is(button, a) { padding-inline: 8px; }
  .form-grid {
    grid-template-columns: 1fr;
  }
  .card {
    padding: 16px;
  }
  .page,
  .stack {
    gap: 14px;
  }
  h1 {
    font-size: 22px;
  }
  th,
  td {
    padding: 11px 10px;
  }
  .page .btn,
  .tabs > :is(button, a),
  .btn,
  .btn.icon {
    min-height: 40px;
  }
  .btn.icon {
    width: 40px;
  }
  input,
  select,
  textarea {
    font-size: 16px;
  }
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    transition-duration: 0s !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}
</style>

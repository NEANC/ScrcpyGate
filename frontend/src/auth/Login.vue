<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { ArrowRight, CheckCircle2, Eye, EyeOff, KeyRound, LoaderCircle, ShieldCheck, UserRound } from '@lucide/vue';
import { ApiError, request } from '../api';
import { errorText, nativeClient, site, t, type SessionResponse } from '../app';
import Preferences from '../components/Preferences.vue';
import Brand from '../components/Brand.vue';
import type { Challenge } from './challenge';
import { verifyChallenge } from './verify';

interface Policy {
  oidc?: 'manual' | 'auto';
  setup_required?: boolean;
  min_password_length?: number;
  locked?: { retry_after_ms: number };
  captcha_required?: boolean;
  captcha_enabled?: boolean;
  challenge?: Challenge;
  expires_in_ms?: number;
}
const username = ref(''),
  password = ref(''),
  confirm = ref(''),
  show = ref(false),
  remember = ref(false);
const initial = ref(true),
  sending = ref(false),
  verifying = ref(false),
  error = ref('');
const setup = ref(false),
  minimum = ref(12),
  captcha = ref(false),
  needHttps = ref(false);
const proof = ref(''),
  expires = ref(0),
  locked = ref(0),
  now = ref(Date.now());
const oidc = ref(false);
const linkError = ref('');
const remaining = computed(() => Math.max(0, Math.ceil((locked.value - now.value) / 1000)));
const valid = computed(() => !!proof.value && now.value < expires.value - 1000);
let controller: AbortController | undefined;
let tick: ReturnType<typeof setInterval>;
let revision = 0;

// Discard work started under a different account or a previous page.
function invalidate() {
  controller?.abort();
  controller = undefined;
  proof.value = '';
  verifying.value = false;
}
watch(username, invalidate, { flush: 'sync' });

// Synchronize enrollment, challenge and lock state with the gateway.
async function inspect(auto = false) {
  const attempt = ++revision;
  invalidate();
  try {
    const policy = await request<Policy>('/api/auth/challenge', { query: { status: 1 } });
    if (attempt !== revision) return;
    if (policy.locked) {
      locked.value = Date.now() + policy.locked.retry_after_ms;
      return;
    }
    setup.value = !!policy.setup_required;
    oidc.value = !!policy.oidc && !setup.value && !nativeClient();
    minimum.value = policy.min_password_length ?? 12;
    if (setup.value) username.value = 'admin';
    needHttps.value = !!policy.captcha_enabled && !crypto.subtle;
    captcha.value = !!policy.captcha_required;
    if (auto && oidc.value && policy.oidc === 'auto') await startOIDC();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    if (attempt === revision) initial.value = false;
  }
}

// Discovery is lazy so the password form remains usable when the provider is offline.
async function startOIDC() {
  if (sending.value) return;
  sending.value = true;
  invalidate();
  try {
    const { url } = await request<{ url: string }>('/api/auth/oidc/start', { method: 'POST' });
    location.assign(url);
  } catch {
    error.value = t('单点登录暂时不可用，请使用密码登录。', 'Single sign-on is unavailable. Sign in with your password.');
  } finally {
    sending.value = false;
  }
}

// Verify the cookie and CSRF before leaving either login flow.
async function enter(result: SessionResponse, name: string, destination: string) {
  const current = await request<SessionResponse>('/api/me');
  if (
    !result.csrf_token ||
    current.csrf_token !== result.csrf_token ||
    result.user.username !== name ||
    current.user.username !== name
  ) {
    throw new Error('SESSION_CHANGED');
  }
  location.replace(current.user.must_change_password ? '/mirror?password_change=1' : destination);
}

// A same-origin POST restores Strict cookies and keeps provider errors out of the UI.
async function initialize() {
  const query = new URLSearchParams(location.search);
  if (location.pathname !== '/auth/oidc/callback') return inspect(query.get('local') !== '1');
  history.replaceState(null, '', '/login?local=1');
  try {
    const result = await request<SessionResponse | { linked: true }>('/api/auth/oidc/finish', {
      method: 'POST',
      body: {
        code: query.has('error') ? '' : query.get('code') ?? '',
        state: query.get('state') ?? '',
        iss: query.get('iss') ?? '',
      },
    });
    if ('linked' in result) location.replace('/mirror?account=1');
    else await enter(result, result.user.username, result.user.is_admin ? '/admin' : '/mirror');
  } catch (e) {
    if (e instanceof ApiError && e.code === 'OIDC_LINK_FAILED') {
      linkError.value = e.status === 409
        ? t('账户或身份已有绑定，请先解除原绑定。', 'This account or identity is already linked.')
        : t('绑定未完成，你仍处于登录状态。', 'Linking was interrupted. You are still signed in.');
      return;
    }
    await inspect();
    if (e instanceof ApiError && e.code === 'OIDC_ACCOUNT_UNAVAILABLE') {
      error.value = t(
        '账号未绑定或不可用。请先用密码登录，在账户设置中绑定单点登录。',
        'Account unavailable or not linked. Sign in with your password and link it in Account settings.',
      );
    } else {
      error.value = t('单点登录未完成，请重试或使用密码登录。', 'Single sign-on was interrupted. Retry or use your password.');
    }
  }
}

// Tie the proof lifetime to the issued challenge and the current account.
async function verify() {
  if (!username.value.trim()) {
    error.value = t('请输入用户名', 'Enter your username');
    return;
  }
  invalidate();
  const job = (controller = new AbortController());
  verifying.value = true;
  error.value = '';
  try {
    const p = await request<Policy>('/api/auth/challenge', {
      query: { user: username.value.trim() },
      signal: job.signal,
    });
    if (job.signal.aborted) return;
    if (p.locked) {
      locked.value = Date.now() + p.locked.retry_after_ms;
      return;
    }
    if (!p.challenge) {
      await inspect();
      return;
    }
    expires.value = p.expires_in_ms == null ? p.challenge.expires_at * 1000 : Date.now() + p.expires_in_ms;
    const value = await verifyChallenge(p.challenge, job.signal);
    if (!job.signal.aborted) proof.value = value;
  } catch (e) {
    if (!job.signal.aborted)
      error.value = e instanceof ApiError ? errorText(e) : t('验证失败，请重试', 'Verification failed. Try again.');
  } finally {
    if (job === controller) verifying.value = false;
  }
}

// Preserve the existing local enrollment, challenge and lockout flow.
async function submit() {
  if (initial.value || sending.value || verifying.value || remaining.value > 0) return;
  const name = username.value.trim();
  error.value = '';
  if (!name || !password.value) {
    error.value = t('请输入用户名和密码', 'Enter your username and password');
    return;
  }
  if (setup.value && Array.from(password.value).length < minimum.value) {
    error.value = t('密码至少需要 ' + minimum.value + ' 个字符', 'Use at least ' + minimum.value + ' characters');
    return;
  }
  if (setup.value && password.value !== confirm.value) {
    error.value = t('两次输入的新密码不一致', 'Passwords do not match');
    return;
  }
  if (captcha.value && (!valid.value || Date.now() >= expires.value - 1000)) {
    error.value = t('请先完成人机验证', 'Verify before signing in');
    return;
  }
  sending.value = true;
  let accepted = false;
  try {
    const result = await request<SessionResponse>('/api/auth/login', {
      method: 'POST',
      body: {
        username: name,
        password: password.value,
        remember: site.remember && remember.value,
        confirm_password: setup.value ? confirm.value : undefined,
        proof: valid.value ? proof.value : undefined,
      },
    });
    accepted = true;
    await enter(result, name, '/mirror');
  } catch (e) {
    invalidate();
    if (accepted)
      error.value = t(
        '会话未生效，请检查 HTTPS 和浏览器的 Cookie 设置。',
        'Session unavailable. Check HTTPS and cookie settings.',
      );
    else if (e instanceof ApiError) {
      if (e.code === 'SETUP_CHANGED') {
        password.value = confirm.value = '';
        await inspect();
      }
      if (e.code.startsWith('CAPTCHA_') || e.payload.captcha_required) captcha.value = true;
      if (e.status === 429) locked.value = Date.now() + Number(e.payload.retry_after_ms || 5000);
      error.value = errorText(e);
    } else error.value = errorText(e);
  } finally {
    sending.value = false;
  }
}

// A restored login page can have stale enrollment state and expired proof.
function restore(event: PageTransitionEvent) {
  if (event.persisted) void inspect();
}
onMounted(() => {
  void initialize();
  tick = setInterval(() => {
    now.value = Date.now();
    if (locked.value && !remaining.value) {
      locked.value = 0;
      error.value = '';
      void inspect();
    }
  }, 1000);
  window.addEventListener('pagehide', invalidate);
  window.addEventListener('pageshow', restore);
});
onBeforeUnmount(() => {
  ++revision;
  invalidate();
  clearInterval(tick);
  window.removeEventListener('pagehide', invalidate);
  window.removeEventListener('pageshow', restore);
});
</script>
<template>
  <main class="signin grid min-h-dvh bg-panel">
    <section class="art relative isolate grid place-items-center overflow-hidden" aria-hidden="true">
      <div class="mesh absolute inset-0 -z-1"></div>
      <svg viewBox="0 0 600 600" fill="none">
        <defs>
          <linearGradient id="screen" x2=".7" y2="1">
            <stop stop-color="#94E3FF" />
            <stop offset=".57" stop-color="#6395FF" />
            <stop offset="1" stop-color="#414AE3" />
          </linearGradient>
          <linearGradient id="glass">
            <stop stop-color="white" stop-opacity=".26" />
            <stop offset="1" stop-color="#bddaff" stop-opacity=".06" />
          </linearGradient>
          <clipPath id="face"><rect x="178" y="85" width="244" height="430" rx="35" /></clipPath>
        </defs>
        <g transform="rotate(-10 300 300)" stroke="#fff" stroke-opacity=".55" stroke-width="1.4">
          <rect x="107" y="147" width="246" height="382" rx="34" transform="rotate(-12 230 338)" fill="url(#glass)" />
          <rect x="241" y="125" width="246" height="382" rx="34" transform="rotate(15 364 316)" fill="url(#glass)" />
          <rect x="166" y="73" width="268" height="454" rx="47" fill="#132f79" />
          <g clip-path="url(#face)" stroke="none">
            <rect x="178" y="85" width="244" height="430" fill="url(#screen)" />
            <path d="M152 361Q193 232 335 234T476 194V550H152Z" fill="#80C6FD" />
            <path d="M149 455Q196 311 320 290T480 122V550H149Z" fill="#4E8AF7" />
            <path d="M149 513Q216 356 348 340T462 202V550H149Z" fill="#315CDC" />
            <path d="M152 554Q182 462 305 422T462 291V550H152Z" fill="#283EAE" />
            <circle cx="300" cy="101" r="5" fill="#193779" />
            <path d="M265 502H335" stroke="white" stroke-width="4" stroke-linecap="round" />
          </g>
          <rect x="178" y="85" width="244" height="430" rx="35" />
        </g>
        <g stroke="white" stroke-width="3" stroke-linecap="round">
          <path
            d="M112 188v-27q0-11 11-11h27m300 0h27q11 0 11 11v27M112 412v27q0 11 11 11h27m300 0h27q11 0 11-11v-27"
          />
          <circle cx="358" cy="336" r="34" fill="#fff" fill-opacity=".15" stroke-opacity=".8" />
          <circle cx="358" cy="336" r="54" stroke-opacity=".25" />
          <path d="m356 331 17 78 15-24 28 33 12-10-28-33 28-8Z" fill="#fff" stroke-linejoin="round" />
        </g>
      </svg>
    </section>
    <div class="entry flex min-w-0 flex-col items-center justify-between gap-12.5">
      <header class="flex w-full items-center justify-between gap-2.5">
        <Brand />
        <Preferences />
      </header>
      <section v-if="linkError" class="grid w-full max-w-[378px] gap-5">
        <h1>{{ t('绑定单点登录', 'Link single sign-on') }}</h1>
        <p role="alert">{{ linkError }}</p>
        <a class="btn primary" href="/mirror?account=1">{{ t('返回账户设置', 'Back to account settings') }}</a>
      </section>
      <form v-else class="grid w-full max-w-[378px] gap-5" id="login-form" @submit.prevent="submit">
        <h1>{{ setup ? t('设置管理员密码', 'Set the admin password') : t('登录', 'Sign in') }}</h1>
        <p class="intro">
          {{
            setup
              ? t(
                  '首次登录，请设置至少 ' + minimum + ' 位的密码。',
                  'Use at least ' + minimum + ' characters to finish setup.',
                )
              : t('登录以访问投屏工作台', 'Sign in to your casting workspace')
          }}
        </p>
        <p class="notice" v-if="site.notice">{{ site.notice }}</p>
        <label class="field" for="username">
          {{ t('用户名', 'Username') }}
          <span class="input">
            <UserRound />
            <input
              id="username"
              name="username"
              v-model="username"
              autocomplete="username"
              autocapitalize="none"
              :readonly="setup"
              required
              :disabled="sending || initial"
              :placeholder="t('请输入用户名', 'Enter your username')"
            />
          </span>
        </label>
        <label class="field" for="password">
          {{ setup ? t('新密码', 'New password') : t('密码', 'Password') }}
          <span class="input">
            <KeyRound />
            <input
              id="password"
              name="password"
              v-model="password"
              :disabled="sending || initial"
              required
              :type="show ? 'text' : 'password'"
              :autocomplete="setup ? 'new-password' : 'current-password'"
              :placeholder="t('请输入密码', 'Enter your password')"
            />
            <button
              type="button"
              class="btn icon"
              :aria-label="show ? t('隐藏密码', 'Hide password') : t('显示密码', 'Show password')"
              :aria-pressed="show"
              @click="show = !show"
            >
              <component :is="show ? EyeOff : Eye" />
            </button>
          </span>
        </label>
        <label class="field" v-if="setup">
          {{ t('确认密码', 'Confirm password') }}
          <span class="input">
            <KeyRound />
            <input
              id="confirm-password"
              name="confirm_password"
              v-model="confirm"
              :disabled="sending"
              :type="show ? 'text' : 'password'"
              required
              autocomplete="new-password"
              :placeholder="t('再次输入新密码', 'Repeat your password')"
            />
          </span>
        </label>
        <label class="keep" v-if="site.remember">
          <input id="login-remember" type="checkbox" v-model="remember" />
          {{ t('保持登录', 'Keep me signed in') }}
        </label>
        <p v-if="remaining" role="status">{{ t('请稍后再登录', 'Try again in') }} · {{ remaining }} s</p>
        <template v-else>
          <p v-if="needHttps" role="status">
            {{ t('人机验证需要 HTTPS 或 localhost。', 'Verification requires HTTPS or localhost.') }}
          </p>
          <button
            type="button"
            v-if="captcha"
            id="login-captcha-verify"
            class="btn"
            :disabled="sending || verifying || needHttps || valid"
            @click="verify"
          >
            <component :is="valid ? CheckCircle2 : ShieldCheck" />
            {{ valid ? t('已验证', 'Verified') : verifying ? t('验证中…', 'Verifying…') : t('点击开始验证', 'Verify') }}
          </button>
        </template>
        <p v-if="error" role="alert" class="error">{{ error }}</p>
        <button
          id="login-submit"
          class="btn primary"
          type="submit"
          :disabled="initial || sending || verifying || remaining > 0"
        >
          <LoaderCircle v-if="initial || sending" class="spin" />
          {{ setup ? t('设置密码并登录', 'Set password and sign in') : t('登录', 'Sign in') }}
          <ArrowRight v-if="!initial && !sending" />
        </button>
        <button
          v-if="oidc"
          id="login-oidc"
          class="btn"
          type="button"
          :disabled="initial || sending || remaining > 0"
          @click="startOIDC"
        >
          <ShieldCheck />
          {{ t('单点登录', 'Single sign-on') }}
        </button>
      </form>
      <footer class="text-xs text-muted">
        © {{ site.title }}
        <span v-if="site.version">· {{ site.version }}</span>
      </footer>
    </div>
  </main>
</template>
<style scoped>
.signin {
  grid-template-columns: minmax(0, 1fr) minmax(520px, 1fr);
}
.entry {
  padding: 36px clamp(30px, 4vw, 80px);
}
.art {
  background:
    radial-gradient(ellipse at 80% 0, #468bff 0%, transparent 66%),
    linear-gradient(158deg, #142959 0%, #214bc2 60%, #4697fa);
}
.art svg {
  width: 94%;
  max-height: 78vh;
  filter: drop-shadow(12px 30px 32px #03238355);
}
.mesh {
  background: linear-gradient(#ffffff10 1px, transparent 1px), linear-gradient(90deg, #ffffff10 1px, transparent 1px);
  background-size: 46px 46px;
  mask-image: radial-gradient(ellipse, #000 35%, transparent);
}
h1 {
  font-size: 30px;
  letter-spacing: -0.6px;
}
.intro {
  color: var(--muted);
  margin: -12px 0 11px;
}
.notice {
  white-space: pre-line;
  overflow-wrap: anywhere;
  border-left: 3px solid var(--primary);
  background: var(--soft);
  padding: 10px 14px;
  border-radius: 4px 8px 8px 4px;
}
.keep,
.input {
  display: flex;
  align-items: center;
  gap: 9px;
}
.keep {
  cursor: pointer;
  font-size: 13px;
}
.input {
  border: 1px solid var(--border);
  border-radius: 10px;
  min-height: 48px;
  padding: 0 10px 0 14px;
  transition: 0.18s ease;
  color: var(--muted);
}
.input input {
  border: none;
  box-shadow: none;
  outline: 0;
  padding: 0;
  min-width: 0;
  flex: 1;
  background: none;
  font-size: 15px;
  min-height: 44px;
}
.input:focus-within {
  box-shadow: 0 0 0 3px var(--soft);
  border-color: var(--primary);
}
.input button {
  border: 0;
}
#login-submit,
#login-oidc {
  min-height: 48px;
  font-size: 15px;
}
@media (max-width: 900px) {
  .art {
    display: none;
  }
  .entry {
    padding: 26px 24px;
  }
  .signin {
    display: flex;
  }
  .entry {
    flex: 1;
  }
  .input input {
    font-size: 16px;
  }
}
</style>

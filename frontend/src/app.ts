import { reactive, ref, watch, watchEffect } from 'vue';
import { request, ApiError } from './api';
import english from './en.json';

type Locale = 'zh-CN' | 'en-US';
export interface User {
  username: string;
  created_at?: string;
  role: string;
  is_admin: boolean;
  must_change_password: boolean;
  password_reminder_pending: boolean;
  last_login_at?: number;
  last_login_ip?: string;
  expires_at: number | null;
  is_active: boolean;
  alas_visible: boolean;
  oidc_enabled?: boolean;
  oidc_linked?: boolean;
  expiration_state?: string;
  remaining_seconds?: number;
}
export interface SessionResponse {
  user: User;
  csrf_token: string;
}
export interface Site {
  title: string;
  locale: Locale;
  notice: string;
  remember: boolean;
  version: string;
}
declare global {
  interface Window {
    ScrcpyGateConfig?: Site;
    RedawnClient?: { api: number; alasNative: boolean; admin?: boolean; landscape?: boolean };
    __rdForceRelay?: boolean;
  }
}

// A local shell can request presentation changes only. Roles still come from /api/me.
export function nativeClient() {
  const client = window.RedawnClient;
  return client?.api === 1 && client.alasNative === true ? client : undefined;
}

export const site: Site = window.ScrcpyGateConfig ?? {
  title: 'ScrcpyGate',
  locale: 'zh-CN',
  notice: '',
  remember: true,
  version: '',
};
export const session = reactive<User>({
  username: '',
  role: '',
  is_admin: false,
  must_change_password: false,
  password_reminder_pending: false,
  expires_at: null,
  is_active: false,
  alas_visible: false,
});
let revision = 0;

// A delayed /me response must never reinstate older privileges.
export async function refreshSession() {
  const stamp = ++revision;
  const { user } = await request<SessionResponse>('/api/me');
  if (stamp === revision) Object.assign(session, user);
}

// A revocation reaches every tab. None may silently restore the shared cookie.
export function returnToLogin() {
  location.replace(session.oidc_enabled ? '/login?local=1' : '/login');
}

// Revoke the current session before returning to the sign-in page.
export async function logout() {
  try {
    await request('/api/auth/logout', { method: 'POST' });
    returnToLogin();
  } catch (e) {
    toast(errorText(e), 'error');
  }
}

// Ignore unavailable storage in private browsing.
export function preference(key: string, value?: string) {
  try {
    if (value !== undefined) localStorage.setItem(key, value);
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

const saved = preference('scrcpygate:locale') || preference('scrcpygate-lang') || site.locale;
export const locale = ref<Locale>(saved.startsWith('en') ? 'en-US' : 'zh-CN');
const savedTheme = preference('scrcpygate-theme');
export const theme = ref(savedTheme === 'dark' || savedTheme === 'light' ? savedTheme : 'system');
const translations: Record<string, string> = english;

// Resolve translated labels on demand, outside user-supplied content.
export function t(zh: string, en?: string) {
  return locale.value === 'en-US' ? (en ?? translations[zh] ?? zh) : zh;
}

// Keep theme and locale in sync across server navigation and embedded views.
export function syncPreferences() {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const apply = () => root.classList.toggle('dark', theme.value === 'system' ? system.matches : theme.value === 'dark');
  watchEffect(() => {
    root.lang = locale.value;
  });
  watch(locale, (value) => {
    preference('scrcpygate:locale', value);
    document.cookie = 'scrcpygate_locale=' + value + '; Path=/; Max-Age=31536000; SameSite=Lax';
  });
  watchEffect((clean) => {
    preference('scrcpygate-theme', theme.value);
    apply();
    system.addEventListener('change', apply);
    clean(() => system.removeEventListener('change', apply));
  });
}

// Format server Unix seconds or UTC timestamps using the browser's timezone.
export function dateTime(value?: string | number | null) {
  if (!value) return '—';
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  return isNaN(date.valueOf()) ? String(value) : date.toLocaleString(locale.value, { hour12: false });
}

// Present transport failures consistently while preserving actionable API details.
export function errorText(error: unknown) {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      TIMEOUT: t('请求超时，请重试', 'Request timed out. Try again.'),
      NETWORK_ERROR: t('无法连接服务，请检查网络', 'Check your connection and try again.'),
      NON_JSON_RESPONSE: t('网关未返回数据，请检查反向代理', 'Unexpected gateway response. Check the proxy.'),
      INVALID_JSON: t('服务器数据格式错误', 'Invalid server response'),
      WAF_BLOCKED: t('请求被网关拒绝', 'Request blocked by the gateway'),
      RATE_LIMITED: t('请求过于频繁，请稍后再试', 'Too many requests. Try again later.'),
    };
    if (messages[error.code]) return messages[error.code];
  }
  return error instanceof Error ? t(error.message) : t('操作失败，请重试', 'Operation failed. Try again.');
}

export const flash = ref<{ message: string; tone: 'success' | 'info' | 'error' }>();
let dismiss: ReturnType<typeof setTimeout>;
// Replace the previous toast, including its expiry timer.
export function toast(message: string, tone: 'success' | 'info' | 'error' = 'info') {
  clearTimeout(dismiss);
  flash.value = { message, tone };
  dismiss = setTimeout(
    () => {
      flash.value = undefined;
    },
    tone === 'error' ? 6500 : 3500,
  );
}

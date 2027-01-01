<script setup lang="ts">
import { ref } from 'vue';
import { AlertCircle, LogOut, MonitorX, ShieldCheck } from '@lucide/vue';
import Dialog from './Dialog.vue';
import { request } from '../api';
import { dateTime, errorText, logout, nativeClient, returnToLogin, session, t, toast } from '../app';

const emit = defineEmits<{ close: [] }>();
const current = ref(''),
  next = ref(''),
  confirm = ref('');
const error = ref(''),
  busy = ref(false);
const mode = ref<'password' | 'revoke' | 'oidc'>('password');

// Clear stale credentials when switching between sensitive actions.
function select(action: typeof mode.value) {
  current.value = next.value = confirm.value = error.value = '';
  mode.value = action;
}

// Binding leaves for the provider. Unlinking keeps password sessions signed in.
async function changeOIDC() {
  const body = { current_password: current.value };
  if (!session.oidc_linked) {
    const { url } = await request<{ url: string }>('/api/account/oidc', { method: 'POST', body });
    location.assign(url);
    return;
  }
  const result = await request<{ signed_out: boolean }>('/api/account/oidc', { method: 'DELETE', body });
  if (result.signed_out) {
    returnToLogin();
    return;
  }
  session.oidc_linked = false;
  select('password');
  toast(t('已解除单点登录绑定', 'Single sign-on unlinked'), 'success');
}

// A password rotation invalidates the old CSRF token and every open socket.
async function submit() {
  if (busy.value) return;
  error.value = '';
  if (!current.value) {
    error.value = t('请填写当前密码', 'Enter your current password');
    return;
  }
  if (mode.value === 'password' && next.value !== confirm.value) {
    error.value = t('两次输入的新密码不一致', 'Passwords do not match');
    return;
  }
  busy.value = true;
  try {
    if (mode.value === 'oidc') {
      await changeOIDC();
    } else if (mode.value === 'revoke') {
      await request('/api/security/sessions/revoke-others', {
        method: 'POST',
        body: { current_password: current.value },
      });
      toast(t('已退出其他设备', 'Other devices signed out'), 'success');
      emit('close');
    } else {
      await request('/api/account/password', {
        method: 'PUT',
        body: {
          current_password: current.value,
          new_password: next.value,
          confirm_password: confirm.value,
        },
      });
      location.replace(location.pathname);
    }
  } catch (e) {
    error.value =
      errorText(e) === 'password change failed'
        ? t('请核对当前密码和新密码要求', 'Check the current password and the new password requirements.')
        : errorText(e);
  } finally {
    busy.value = false;
  }
}

// Ignore reminders only after the user explicitly dismisses them.
async function close() {
  if (session.must_change_password || busy.value) return;
  if (session.password_reminder_pending) {
    try {
      await request('/api/account/password-reminder/dismiss', { method: 'POST' });
      session.password_reminder_pending = false;
    } catch (e) {
      toast(errorText(e), 'error');
    }
  }
  emit('close');
}
</script>
<template>
  <Dialog drawer :locked="session.must_change_password || busy" :title="t('账户设置', 'Account settings')" @close="close">
    <div class="stack">
      <div v-if="!session.must_change_password" class="identity">
        <span class="avatar" aria-hidden="true">{{ Array.from(session.username)[0] }}</span>
        <strong>{{ session.username }}</strong>
        <span class="tag">{{ session.is_admin ? t('管理员', 'Admin') : t('普通用户', 'User') }}</span>
      </div>
      <div class="muted">
        {{ t('有效期', 'Access until') }} ·
        {{ session.expires_at ? dateTime(session.expires_at) : t('长期有效', 'No expiration') }}
      </div>
      <div v-if="session.last_login_at" class="muted">
        {{ t('上次登录', 'Last sign-in') }} · {{ dateTime(session.last_login_at) }} {{ session.last_login_ip }}
      </div>
      <p v-if="session.must_change_password || session.password_reminder_pending" class="hint">
        <AlertCircle />
        {{
          session.must_change_password
            ? t('继续前必须修改密码', 'Change your password before continuing')
            : t('管理员提醒你修改密码', 'An administrator requested a password change')
        }}
      </p>
      <form class="stack" @submit.prevent="submit">
        <p v-if="mode === 'oidc'" class="hint">
          {{
            session.oidc_linked
              ? t('解除绑定会退出所有单点登录会话。', 'Unlinking signs out all single sign-on sessions.')
              : t('确认当前密码后，将跳转到身份服务绑定你的账号。', 'Confirm your password to link your account at the identity provider.')
          }}
        </p>
        <label class="field">
          {{ t('当前密码', 'Current password') }}
          <input required v-model="current" autocomplete="current-password" type="password" autofocus />
        </label>
        <template v-if="mode === 'password'">
          <label class="field">
            {{ t('新密码', 'New password') }}
            <input required v-model="next" autocomplete="new-password" type="password" />
          </label>
          <label class="field">
            {{ t('确认新密码', 'Confirm new password') }}
            <input required v-model="confirm" autocomplete="new-password" type="password" />
          </label>
          <p class="muted">{{ t('保存后，其他设备将退出登录。', 'This will sign out other devices.') }}</p>
        </template>
        <p v-else-if="mode === 'revoke'">
          {{ t('此账户在其他设备上的会话将立即结束。', 'All other sessions will end immediately.') }}
        </p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <div class="actions">
          <button type="button" v-if="mode !== 'password'" class="btn" :disabled="busy" @click="select('password')">
            {{ t('返回', 'Back') }}
          </button>
          <button type="button" v-else-if="!session.must_change_password" class="btn" :disabled="busy" @click="select('revoke')">
            <MonitorX />
            {{ t('退出其他设备', 'Sign out other devices') }}
          </button>
          <button v-if="mode === 'oidc'" class="btn primary" :disabled="busy">
            {{ session.oidc_linked ? t('确认解除绑定', 'Confirm unlink') : t('前往绑定', 'Continue to provider') }}
          </button>
          <button v-else class="btn primary" :disabled="busy">
            {{ mode === 'revoke' ? t('确认退出', 'Confirm sign out') : t('保存新密码', 'Update password') }}
          </button>
        </div>
      </form>
      <button
        v-if="session.oidc_enabled && !nativeClient() && session.is_active && !session.must_change_password && mode === 'password'"
        id="account-oidc"
        class="btn"
        :disabled="busy"
        @click="select('oidc')"
      >
        <ShieldCheck />
        {{ session.oidc_linked ? t('解除单点登录绑定', 'Unlink single sign-on') : t('绑定单点登录', 'Link single sign-on') }}
      </button>
      <button class="btn danger" @click="logout">
        <LogOut />
        {{ t('退出登录', 'Sign out') }}
      </button>
    </div>
  </Dialog>
</template>
<style scoped>
.stack {
  gap: 12px;
  overflow-wrap: anywhere;
}
.identity {
  display: grid;
  grid-template-columns: 44px 1fr;
  gap: 3px 12px;
  justify-items: start;
  font-size: var(--ui-section);
}
.avatar {
  display: grid;
  place-items: center;
  grid-row: span 2;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--solid);
  color: white;
  font-weight: var(--ui-weight);
}
.identity,
.hint {
  align-items: center;
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--hover);
}
.muted {
  font-size: var(--ui-meta);
}
.hint {
  display: flex;
  gap: 10px;
  color: var(--warning);
}
.actions {
  flex-direction: column-reverse;
  align-items: stretch;
}
.btn {
  min-height: 38px;
  border-radius: 99px;
}
.btn.danger {
  background: color-mix(in srgb, var(--danger) 6%, var(--panel));
  border-color: color-mix(in srgb, var(--danger) 25%, transparent);
}
</style>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue';
import { Bell, CheckCheck } from '@lucide/vue';
import { request } from '../api';
import { dateTime, errorText, t, toast } from '../app';
import Dialog from './Dialog.vue';

interface Notice {
  id: number;
  kind: string;
  data: {
    config?: string;
    title?: string;
    message?: string;
    device?: string;
    actor?: string;
    scope?: string;
    revoked?: boolean;
    fields?: string[];
    expires_at?: number;
  };
  created_at: number;
  read: boolean;
  href: string;
}
const inbox = ref<Notice[]>([]);
const unread = ref(0),
  open = ref(false),
  busy = ref(false),
  failure = ref('');
let timer: ReturnType<typeof setInterval>;
let revision = 0;

// Keep arbitrary instance names and account identifiers as plain Vue text.
function describe({ kind, data }: Notice) {
  const labels: Record<string, string> = {
    account_expiring: t('账户即将到期，请联系管理员续期', 'Account expiring soon. Contact an administrator.'),
    account_expired: t('账户已到期，设备与 ALAS 权限已失效', 'Account expired. Device and ALAS access stopped.'),
    alas_guard_failed: t('ALAS 实例恢复失败', 'ALAS instance recovery failed'),
    alas_message: data.title || t('ALAS 通知', 'ALAS notification'),
    login_environment_changed: t(
      '登录环境发生变化，如非本人操作请修改密码',
      'New sign-in environment. Change your password if unexpected.',
    ),
    account_updated: t('账户信息已更新', 'Account updated'),
    permission_changed: data.revoked ? t('权限已收回', 'Permissions revoked') : t('权限已变更', 'Permissions changed'),
    session_disconnected: t('管理员结束了投屏会话', 'An administrator ended the cast'),
    device_unavailable: t('设备已不可用', 'Device unavailable'),
  };
  return [
    labels[kind] ?? t('新通知', 'Notification'),
    data.config,
    typeof data.device === 'string' && data.device,
    data.message,
    data.actor,
    data.expires_at && dateTime(data.expires_at),
    data.fields?.map((f) => t(f)).join(', '),
  ]
    .filter(Boolean)
    .join(' · ');
}

// Never let an older poll overwrite a read acknowledgement.
async function load() {
  if (document.hidden || busy.value) return;
  const stamp = ++revision;
  try {
    const result = await request<{ items: Notice[]; unread: number }>('/api/notifications', {
      query: { limit: 20 },
    });
    if (stamp !== revision) return;
    inbox.value = result.items;
    unread.value = result.unread;
    failure.value = '';
  } catch (e) {
    if (stamp === revision) failure.value = errorText(e);
  }
}

// The unread total includes notices outside the current page.
async function mark(item?: Notice) {
  if (busy.value) return;
  busy.value = true;
  ++revision;
  try {
    if (!item?.read) {
      await request('/api/notifications/read', {
        method: 'POST',
        body: item ? { ids: [item.id] } : { all: true },
      });
      if (item) {
        item.read = true;
        unread.value = Math.max(0, unread.value - 1);
      } else {
        inbox.value.forEach((row) => (row.read = true));
        unread.value = 0;
      }
    }
    if (item?.href) {
      const link = new URL(item.href, location.href);
      if (link.origin === location.origin) location.assign(link);
    }
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void load();
  timer = setInterval(load, 60000);
  document.addEventListener('visibilitychange', load);
});
onBeforeUnmount(() => {
  ++revision;
  clearInterval(timer);
  document.removeEventListener('visibilitychange', load);
});
</script>
<template>
  <button
    class="btn icon bell"
    :aria-label="t('通知', 'Notifications') + ' ' + unread"
    @click="
      open = true;
      load();
    "
  >
    <Bell />
    <span v-if="unread">{{ unread > 99 ? '99+' : unread }}</span>
  </button>
  <Dialog v-if="open" class="notify-pop" :title="t('通知', 'Notifications')" @close="open = false">
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <div v-else-if="!inbox.length" class="empty">{{ t('暂无通知', 'No notifications') }}</div>
    <button
      v-for="row in inbox"
      :key="row.id"
      class="notice"
      :class="{ new: !row.read }"
      :disabled="busy"
      @click="mark(row)"
    >
      {{ describe(row) }}
      <small>{{ dateTime(row.created_at) }}</small>
    </button>
    <template #headerActions>
      <button class="btn mark" :disabled="!unread || busy" @click="mark()">
        <CheckCheck />
        {{ t('全部已读', 'Mark all as read') }}
      </button>
    </template>
  </Dialog>
</template>
<style scoped>
.bell {
  position: relative;
  anchor-name: --notification-bell;
}
dialog.notify-pop {
  position-anchor: --notification-bell;
  inset: 58px 12px auto auto;
  margin: 0;
  width: min(320px, calc(100vw - 24px));
  border-radius: 12px;
  box-shadow: 0 16px 40px rgb(0 0 0 / 18%);
}
@supports (top: anchor(bottom)) {
  dialog.notify-pop {
    top: calc(anchor(bottom) + 8px);
    right: clamp(12px, anchor(right), 100vw - 332px);
  }
}
.notify-pop::backdrop {
  background: transparent;
  backdrop-filter: none;
}
.notify-pop :deep(section) {
  max-height: calc(100dvh - 80px);
}
.notify-pop :deep(header) {
  padding: 9px 14px;
}
.notify-pop :deep(.body) {
  max-height: min(52dvh, 380px);
  padding: 6px;
  scrollbar-width: thin;
}
.btn.mark {
  min-height: 24px;
  padding: 0 9px;
  border: 0;
  border-radius: 99px;
  background: var(--hover);
  color: var(--muted);
}
.empty {
  padding: 26px 14px;
  font-size: var(--ui-font);
}
.bell span {
  position: absolute;
  right: -4px;
  top: -5px;
  background: var(--danger);
  font-size: var(--ui-meta);
  color: white;
  border-radius: 12px;
  padding: 1px 4px;
}
.notice {
  display: grid;
  text-align: left;
  width: 100%;
  gap: 3px;
  padding: 9px 8px;
  font-size: var(--ui-font);
  line-height: 1.45;
  color: var(--text);
  border-radius: 10px;
  background: transparent;
  overflow-wrap: anywhere;
}
.notice:hover {
  background: var(--bg);
}
small {
  font-size: var(--ui-meta);
  font-weight: 400;
  color: var(--muted);
}
.new {
  font-weight: var(--ui-weight);
  background: var(--soft);
  margin-bottom: 2px;
}
</style>

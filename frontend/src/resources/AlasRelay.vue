<script setup lang="ts">
import { computed, ref } from 'vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';

interface Instance {
  name: string;
  state: string;
  revision?: string;
}
export interface RelaySettings {
  enabled: boolean;
  origin: string;
  items: Record<string, Instance>;
}

const props = defineProps<{ initial: RelaySettings; disabled: boolean }>();
const emit = defineEmits<{ saved: [settings: RelaySettings] }>();
const settings = ref(props.initial);
const enabled = ref(settings.value.enabled);
const origin = ref(settings.value.origin || location.origin);
const busy = ref(false);
const error = ref('');
const changed = computed(() => enabled.value !== settings.value.enabled);
const labels = computed<Record<string, string>>(() => ({
  pending: t('等待配置', 'Pending'),
  waiting: t('停机后自动配置', 'Waiting for stop'),
  active: t('已接入', 'Connected'),
  manual: t('已保留原配置', 'Existing settings preserved'),
  replace: t('等待切换', 'Switch pending'),
  restoring: t('等待恢复原配置', 'Restoring'),
  unavailable: t('读取失败，稍后重试', 'Unavailable, retrying'),
}));

// Keep the notification update independent of unsaved WebUI credentials.
async function update(action: 'refresh' | 'save', instance?: Instance) {
  if (busy.value || props.disabled) return;
  if (instance && !window.confirm(t(
    `将「${instance.name}」切换到网关转发？关闭转发时将恢复原配置。`,
    `Switch ${instance.name} to gateway forwarding? Disabling restores the original settings.`,
  ))) return;
  busy.value = true;
  error.value = '';
  try {
    const body = { enabled: enabled.value, origin: origin.value, replace: instance?.name, revision: instance?.revision };
    const data = await request<RelaySettings>('/api/admin/alas/relay', action === 'refresh' ? {} : { method: 'PUT', body });
    settings.value = data;
    enabled.value = data.enabled;
    origin.value = data.origin || location.origin;
    emit('saved', data);
    if (action === 'save') toast(t('转发设置已保存', 'Relay settings saved'), 'success');
  } catch (reason) {
    error.value = errorText(reason);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <fieldset class="stack" :disabled="busy || disabled">
    <label class="check">
      <input v-model="enabled" type="checkbox" />
      {{ t('自动转发实例通知', 'Forward instance notifications') }}
    </label>
    <small v-if="enabled" class="muted">
      {{ t('自动接入已绑定实例，暂停 QQ 模板同步。外部推送请在通知推送中启用 ALAS 实例异常。',
           'Connect bound instances and pause QQ template sync. Enable ALAS failures in Notifications for external alerts.') }}
    </small>
    <label v-if="enabled">
      {{ t('ALAS 可访问的网关地址', 'Gateway address reachable from ALAS') }}
      <input v-model.trim="origin" type="url" :disabled="settings.enabled" required />
    </label>
    <small v-if="changed && !enabled" class="muted">
      {{ t('立即停止接收，实例停机后恢复原配置。', 'Stop receiving immediately and restore settings after the instance stops.') }}
    </small>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <button v-if="changed" class="btn" :disabled="enabled && !origin" @click="update('save')">
      {{ t('保存转发设置', 'Save forwarding settings') }}
    </button>
    <template v-else-if="settings.enabled || Object.keys(settings.items).length">
      <div v-for="item in settings.items" :key="item.name">
        {{ item.name }} · {{ labels[item.state] }}
        <button v-if="item.state === 'manual'" class="btn" @click="update('save', item)">
          {{ t('切换到网关转发', 'Use gateway forwarding') }}
        </button>
      </div>
      <button class="btn" @click="update('refresh')">{{ t('刷新转发状态', 'Refresh relay status') }}</button>
    </template>
  </fieldset>
</template>

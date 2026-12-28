<script setup lang="ts">
import { computed, ref } from 'vue';
import Dialog from '../components/Dialog.vue';
import { t, dateTime } from '../app';
import { type Audit, label, tone } from './audit';
import { copyRecord } from './logfiles';
const copied = ref('');
const props = defineProps<{ item: Audit; link?: boolean }>();
defineEmits<{ close: [] }>();
const fields = computed(() => {
  const row = props.item;
  return [
    [t('时间', 'Time'), dateTime(row.ts)],
    [t('用户', 'User'), row.username],
    [t('角色', 'Role'), row.actor_role],
    [t('级别', 'Severity'), row.severity],
    [t('来源 IP', 'Source IP'), row.source_ip],
    [t('事件', 'Event'), row.action],
    [
      t('目标', 'Target'),
      [row.target_type && label('target', row.target_type), row.device_name, row.target_id].filter(Boolean).join(' · '),
    ],
    [t('原因', 'Reason'), row.reason && label('reason', row.reason)],
    [t('详情', 'Details'), row.detail],
    [t('客户端', 'User agent'), row.user_agent],
    [t('结构版本', 'Schema'), row.schema_version?.toString()],
    [t('事件摘要', 'Event hash'), row.event_hash],
    [t('上一条摘要', 'Previous hash'), row.prev_hash],
    [t('事件 ID', 'Event ID'), row.event_id],
    [t('请求 ID', 'Request ID'), row.request_id],
  ].filter(([, value]) => value);
});
</script>
<template>
  <Dialog :title="label('action', item.action)" @close="$emit('close')">
    <span class="tag" :class="tone(item.outcome)">{{ label('result', item.outcome) }}</span>
    <dl>
      <template v-for="[name, value] in fields" :key="name">
        <dt>{{ name }}</dt>
        <dd>{{ value }}</dd>
      </template>
    </dl>
    <pre v-if="item.metadata && Object.keys(item.metadata).length">{{ JSON.stringify(item.metadata, null, 2) }}</pre>
    <template #footer>
      <small role="status">{{ copied }}</small>
      <button class="btn" @click="copyRecord(JSON.stringify(item, null, 2)).then((value) => (copied = value))">
        {{ t('复制详情', 'Copy details') }}
      </button>
      <a v-if="link" class="btn primary" :href="'/logs?event_id=' + encodeURIComponent(item.event_id)">
        {{ t('查看审计日志', 'View audit log') }}
      </a>
    </template>
  </Dialog>
</template>
<style scoped>
dl {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 10px 22px;
}
dt {
  color: var(--muted);
}
dd,
pre {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  margin: 0;
}
pre {
  background: var(--bg);
  padding: 14px;
  border-radius: 8px;
}
</style>

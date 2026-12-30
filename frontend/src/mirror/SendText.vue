<script setup lang="ts">
import { ref, watch } from 'vue';
import { Trash2 } from '@lucide/vue';
import { preference, session, t, toast } from '../app';
import Dialog from '../components/Dialog.vue';

defineProps<{ recipients: string[] }>();
const emit = defineEmits<{ close: []; send: [text: string] }>();
const key = 'scrcpygate-quick-text:' + session.username + ':' + session.created_at;
const draft = ref('');
const snippets = ref<string[]>([]);
watch(() => [session.username, session.created_at], () => emit('close'));

// Load on open so that every device sees edits made in another tile.
try {
  const saved: unknown = JSON.parse(preference(key) || '[]');
  if (Array.isArray(saved)) snippets.value = saved.filter(item => typeof item === 'string' && item.length);
} catch {
  /* Invalid browser storage must not block one-off text input. */
}

/** 只持久化用户明确保存的文本，存储失败时保留现有列表。 */
function save(items: string[]) {
  const encoded = JSON.stringify(items);
  if (preference(key, encoded) === encoded) snippets.value = items;
  else toast(t('无法保存到此浏览器', 'Could not save in this browser'), 'error');
}
</script>

<template>
  <Dialog :title="t('发送文本到设备', 'Send text to device')" @close="emit('close')">
    <form class="stack" @submit.prevent="draft && emit('send', draft)">
      <p class="recipients">{{ recipients.join(' · ') }}</p>
      <label class="field">
        {{ t('文本内容', 'Text') }}
        <textarea v-model="draft" autofocus rows="4" />
      </label>
      <div class="flex flex-wrap justify-between gap-2">
        <button class="btn" type="button" data-text="save" :disabled="!draft || snippets.includes(draft)"
          @click="save([draft, ...snippets])">{{ t('存为快捷文本', 'Save snippet') }}</button>
        <button class="btn primary" type="submit" :disabled="!draft">
          {{ recipients.length > 1 ? t('发送到 ' + recipients.length + ' 台', 'Send to ' + recipients.length + ' devices') : t('发送', 'Send') }}
        </button>
      </div>
      <small class="muted">{{ t('快捷文本保存在当前浏览器，请勿保存密码等敏感信息。', 'Snippets are saved in this browser. Avoid saving sensitive information.') }}</small>
      <div v-for="(item, index) in snippets" :key="item" class="flex gap-2">
        <button type="button" class="btn min-w-0 flex-1" data-text="reuse" :title="item" @click="draft = item">
          <span class="truncate">{{ item }}</span>
        </button>
        <button class="btn icon" type="button" data-text="remove" :aria-label="t('删除快捷文本 ', 'Delete snippet ') + (index + 1)"
          @click="save(snippets.filter(value => value !== item))"><Trash2 /></button>
      </div>
    </form>
  </Dialog>
</template>

<style scoped>
.recipients { overflow-wrap: anywhere; color: var(--muted); }
</style>

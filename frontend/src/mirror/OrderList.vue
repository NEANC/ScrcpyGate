<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { GripVertical } from '@lucide/vue';
import { preference, session, t } from '../app';

const props = defineProps<{ ids: string[]; scope: string[] }>();
const key = computed(() => 'scrcpygate:mirror-order:v1:' + JSON.stringify([session.username, ...props.scope]));
const sort = ref<string[]>([]);
const drag = ref('');
const order = computed(() => {
  const shown = new Set(props.ids);
  const known = new Set(sort.value.filter((id) => shown.has(id)));
  return [...new Set([...known, ...shown])];
});

// Only the sidebar changes order. A saved entry can never add a hidden stream.
watch(
  key,
  (value) => {
    drag.value = '';
    try {
      const saved = JSON.parse(preference(value) || '[]');
      sort.value = Array.isArray(saved) ? saved : [];
    } catch {
      sort.value = [];
    }
  },
  { immediate: true },
);

// Use the same move operation for the keyboard and the pointer handle.
function move(id: string, target: number) {
  const list = order.value.slice();
  const from = list.indexOf(id);
  if (from < 0 || target < 0 || target >= list.length || from === target) return;
  list.splice(from, 1);
  list.splice(target, 0, id);
  sort.value = list;
  preference(key.value, JSON.stringify(list));
}

// Capture only the drag handle. Swiping a device name still scrolls its list.
function begin(event: PointerEvent, id: string) {
  if (event.button !== 0 || !event.isPrimary) return;
  const handle = event.currentTarget as HTMLElement;
  handle.setPointerCapture(event.pointerId);
  drag.value = id;
}

// Drop exclusively within this handle's own list.
function end(event: PointerEvent) {
  const list = (event.currentTarget as HTMLElement).closest('ul');
  const item = document.elementFromPoint(event.clientX, event.clientY)?.closest('li');
  if (item && item.parentElement === list) move(drag.value, Array.from(list!.children).indexOf(item));
  drag.value = '';
}
</script>
<template>
  <ul class="m-0 grid list-none gap-1 p-0">
    <li
      v-for="(id, i) in order"
      :key="id"
      class="flex items-center rounded-xl hover:bg-surface"
      :class="{ 'bg-surface': drag === id }"
    >
      <slot :id="id" />
      <button
        v-if="order.length > 1"
        class="handle"
        :aria-label="t('调整顺序', 'Reorder') + ' ' + (i + 1)"
        @keydown.up.prevent="move(id, i - 1)"
        @keydown.down.prevent="move(id, i + 1)"
        @pointerdown="begin($event, id)"
        @pointerup="end"
        @pointercancel="drag = ''"
      >
        <GripVertical />
      </button>
    </li>
  </ul>
</template>
<style scoped>
.handle {
  padding: 10px 3px;
  cursor: grab;
  touch-action: none;
  color: var(--muted);
  opacity: 0.6;
}
.handle:hover,
.handle:focus-visible {
  opacity: 1;
  color: var(--primary);
}
</style>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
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
  <ul class="m-0 grid list-none p-0">
    <li
      v-for="(id, i) in order"
      :key="id"
      :class="{ dragging: drag === id, sortable: order.length > 1 }"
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
      />
    </li>
  </ul>
</template>
<style scoped>
ul {
  gap: 6px;
  grid-template-columns: minmax(0, 1fr);
}
li {
  position: relative;
  --grip: 26px;
}
.sortable :slotted(button) {
  padding-inline-end: calc(var(--grip) + 4px);
}
.handle {
  position: absolute;
  inset-inline-end: 2px;
  top: 50%;
  transform: translateY(-50%);
  display: grid;
  place-items: center;
  width: var(--grip);
  height: 44px;
  border-radius: 9px;
  cursor: grab;
  touch-action: none;
  user-select: none;
  color: var(--muted);
}
.handle::before {
  content: '';
  width: 3px;
  height: 3px;
  border-radius: 50%;
  box-shadow: -3px -6px, 3px -6px, -3px 0, 3px 0, -3px 6px, 3px 6px;
}
.handle:hover,
.handle:focus-visible {
  background: var(--hover);
  color: var(--text);
}
.dragging {
  opacity: 0.58;
}
.dragging .handle {
  cursor: grabbing;
}
@media (max-width: 640px), (pointer: coarse) {
  li { --grip: 44px; }
}
@media (max-height: 680px) {
  ul { gap: 4px; }
}
</style>

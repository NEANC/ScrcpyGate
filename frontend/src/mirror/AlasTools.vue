<script setup lang="ts">
import { RotateCw } from '@lucide/vue';
import { t } from '../app';

defineProps<{ compact: boolean; mobile: boolean }>();
const rotated = defineModel<boolean>('rotated', { required: true });
const zoom = defineModel<number>({ required: true });
</script>

<template>
  <div class="alas-tools">
    <button v-if="compact" type="button" class="toggle" popovertarget="alas-controls"
      :aria-label="t('ALAS 面板操作', 'ALAS panel controls')">ALAS</button>
    <div id="alas-controls" :popover="compact ? 'auto' : undefined" role="group"
      :aria-label="t('ALAS 面板操作', 'ALAS panel controls')">
      <label>
        <span>ALAS</span>
        <input v-model.number="zoom" type="range" min="50" max="150" step="5"
          :aria-label="t('ALAS 缩放', 'ALAS zoom')" :aria-valuetext="zoom + '%'" />
        <output>{{ zoom }}%</output>
      </label>
      <button type="button" class="reset" :disabled="zoom === 100" @click="zoom = 100"
        :aria-label="t('重置 ALAS 缩放', 'Reset ALAS zoom')">{{ t('重置', 'Reset') }}</button>
      <button v-if="mobile" class="rotate" type="button" :aria-pressed="rotated"
        :aria-label="t('切换 ALAS 横竖屏', 'Rotate ALAS')" @click="rotated = !rotated">
        <RotateCw />{{ rotated ? t('还原', 'Restore') : t('横竖', 'Turn') }}
      </button>
      <div id="alas-actions"></div>
    </div>
  </div>
</template>

<style scoped>
.alas-tools {
  flex: none;
  order: 2;
  font-size: var(--ui-meta);
}
.toggle, #alas-controls {
  background: var(--segment);
  color: var(--text);
  border-radius: 11px;
}
#alas-controls {
  padding: 3px;
  border: none;
}
#alas-controls:not([popover]), #alas-controls:popover-open, label, #alas-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}
label { padding-inline: 6px 0; font-weight: var(--ui-weight); }
input { width: clamp(78px, 6vw, 116px); cursor: pointer; }
output { min-width: 4ch; font-variant-numeric: tabular-nums; text-align: right; }
button, #alas-actions :deep(:is(button, a)) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  min-width: 32px;
  padding-inline: 6px;
  color: var(--text);
  border-radius: 8px;
}
.rotate { gap: 3px; white-space: nowrap; }
.rotate[aria-pressed='true'] { background: var(--solid); color: white; }
#alas-actions { gap: 0; border-left: 1px solid var(--border); padding-left: 3px; }
button:enabled:hover, #alas-actions :deep(:is(button:enabled, a):hover) { background: var(--hover); }
#alas-controls[popover] {
  position: fixed;
  inset: 56px 6px auto auto;
  margin: 0;
  padding: 5px;
  max-width: calc(100vw - 12px);
  background: var(--panel);
  border: 1px solid var(--border);
  box-shadow: 0 5px 22px #0002;
}
#alas-controls[popover] label { flex: 1; min-width: 0; }
#alas-controls[popover] input { flex: 1; min-width: 48px; width: 96px; }
#alas-controls[popover] button, #alas-controls[popover] :deep(a), .toggle { height: 36px; }
@media (max-width: 400px) {
  label span, .rotate svg { display: none; }
  .toggle { padding-inline: 3px; font-size: 11px; }
}
</style>

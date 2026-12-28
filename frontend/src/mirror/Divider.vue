<script setup lang="ts">
const value = defineModel<number>({ required: true });
const props = defineProps<{
  label: string;
  min: number;
  max: number;
  initial: number;
  percent?: boolean;
  stacked?: boolean;
}>();
let origin = 0,
  start = 0,
  scale = 1;

// Calculate a percentage from the actual split panel, independent of sidebar width.
function begin(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary) return;
  const bar = event.currentTarget as HTMLElement;
  origin = props.stacked ? event.clientY : event.clientX;
  start = value.value;
  scale = props.percent ? 100 / (props.stacked ? bar.parentElement!.clientHeight : bar.parentElement!.clientWidth) : 1;
  bar.setPointerCapture(event.pointerId);
}

// Preserve usable minimum widths for both adjacent panels.
function resize(current: number) {
  value.value = Math.min(props.max, Math.max(props.min, Math.round(current)));
}

// Pointer capture continues across embedded video and editor surfaces.
function move(event: PointerEvent) {
  if ((event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId))
    resize(start + ((props.stacked ? event.clientY : event.clientX) - origin) * scale);
}
</script>
<template>
  <div
    class="divider"
    :class="{ stacked, percent }"
    role="separator"
    tabindex="0"
    :aria-orientation="stacked ? 'horizontal' : 'vertical'"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    :aria-valuenow="value"
    @pointerdown="begin"
    @pointermove="move"
    @pointerup="move"
    @dblclick="resize(initial)"
    @keydown.left.prevent="!stacked && resize(value - (percent ? 3 : 16))"
    @keydown.right.prevent="!stacked && resize(value + (percent ? 3 : 16))"
    @keydown.up.prevent="stacked && resize(value - 3)"
    @keydown.down.prevent="stacked && resize(value + 3)"
    @keydown.home.prevent="resize(min)"
    @keydown.end.prevent="resize(max)"
  />
</template>
<style scoped>
.divider {
  position: relative;
  flex: none;
  z-index: 4;
  cursor: col-resize;
  width: 10px;
  margin-inline: -5px;
  touch-action: none;
}
.divider:not(.percent)::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 4px;
  background: var(--border);
  width: 1px;
}
.divider::after {
  content: '';
  position: absolute;
  inset: calc(50% - 18px) auto auto 3px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--muted) 48%, transparent);
  width: 4px;
  height: 36px;
}
.divider:hover::after,
.divider:focus-visible::after {
  background: var(--primary);
}
.divider.stacked {
  margin: 0;
  width: auto;
  height: 20px;
  cursor: row-resize;
}
.divider.stacked::after {
  inset: 8px auto auto 45%;
  width: 10%;
  height: 4px;
  border-radius: 4px;
}
@media (max-width: 900px) {
  .divider:not(.percent) {
    display: none;
  }
}
</style>

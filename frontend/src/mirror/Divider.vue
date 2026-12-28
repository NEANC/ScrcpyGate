<script setup lang="ts">
const value=defineModel<number>({required:true})
const props=defineProps<{label:string;min:number;max:number;initial:number;percent?:boolean}>()
let origin=0,start=0,scale=1

// Calculate a percentage from the actual split panel, independent of sidebar width.
function begin(event:PointerEvent) {
  if(event.button!==0||!event.isPrimary)return
  const bar=event.currentTarget as HTMLElement
  origin=event.clientX
  start=value.value
  scale=props.percent?100/bar.parentElement!.clientWidth:1
  bar.setPointerCapture(event.pointerId)
}

// Preserve usable minimum widths for both adjacent panels.
function resize(current:number) {
  value.value=Math.min(props.max,Math.max(props.min,Math.round(current)))
}

// Pointer capture continues across embedded video and editor surfaces.
function move(event:PointerEvent) {
  if((event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId))
    resize(start+(event.clientX-origin)*scale)
}
</script>
<template>
  <div class="divider" role="separator" tabindex="0" aria-orientation="vertical" :aria-label="label"
    :aria-valuemin="min" :aria-valuemax="max" :aria-valuenow="value" @pointerdown="begin"
    @pointermove="move" @dblclick="resize(initial)" @keydown.left.prevent="resize(value-(percent?3:16))"
    @keydown.right.prevent="resize(value+(percent?3:16))" @keydown.home.prevent="resize(initial)"/>
</template>
<style scoped>
.divider{position:relative;flex:none;z-index:4;cursor:col-resize;width:10px;margin-inline:-5px;touch-action:none}
.divider::after{content:"";position:absolute;inset:0 auto 0 4px;background:var(--border);width:1px}
.divider:hover::after,.divider:focus-visible::after{background:var(--primary);width:3px}
@media(max-width:900px){.divider{display:none}}
</style>

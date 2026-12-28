<script setup lang="ts">
import { Check, Circle, MonitorSmartphone } from '@lucide/vue'
import type { MirrorDevice } from './model'
import { t } from '../app'

defineProps<{devices:MirrorDevice[];selected:string;gridIds:string[];grid:boolean;loading:boolean;error:string}>()
const emit=defineEmits<{select:[id:string];toggle:[id:string]}>()

/** Emits an explicit single-device selection. */
function choose(id:string){emit('select',id)}

/** Adds or removes a device from the multi-view set. */
function toggle(id:string){emit('toggle',id)}
</script>
<template>
  <aside class="flex w-64 shrink-0 flex-col border-r border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-950 max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:w-[min(82vw,320px)]">
    <div class="flex items-center gap-3 border-b border-slate-200 p-4 dark:border-slate-800"><MonitorSmartphone class="text-blue-600"/><div class="min-w-0 flex-1"><h2 class="font-semibold">{{t('设备','Devices')}}</h2><p class="text-xs text-slate-500">{{devices.length}} {{t('台设备','devices')}}</p></div></div>
    <div class="min-h-0 flex-1 space-y-2 overflow-y-auto p-3" aria-label="设备列表">
      <p v-if="loading" class="rounded-xl bg-slate-50 p-4 text-sm text-slate-500 dark:bg-slate-900">{{t('正在读取设备…','Loading devices…')}}</p>
      <div v-else-if="error" class="rounded-xl border border-red-200 p-4 text-sm text-red-700 dark:border-red-900 dark:text-red-300" role="alert">{{error}}</div>
      <p v-else-if="!devices.length" class="rounded-xl bg-slate-50 p-4 text-sm text-slate-500 dark:bg-slate-900">{{t('暂无可访问设备','No accessible devices')}}</p>
      <article v-for="device in devices" :key="device.id" class="rounded-xl border p-2 transition" :class="selected===device.id&&!grid?'border-blue-500 bg-blue-50 dark:bg-blue-950/40':gridIds.includes(device.id)?'border-blue-300 bg-blue-50/60 dark:border-blue-800 dark:bg-blue-950/20':'border-slate-200 dark:border-slate-800'">
        <button class="flex w-full items-center gap-3 rounded-lg p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-blue-500" :aria-pressed="selected===device.id&&!grid" @click="choose(device.id)"><span class="h-2.5 w-2.5 shrink-0 rounded-full" :class="device.online?'bg-emerald-500':'bg-slate-300'"/><span class="min-w-0 flex-1"><strong class="block truncate text-sm">{{device.name}}</strong><small class="block truncate text-slate-500">{{device.model}} · {{device.online?t('在线','Online'):t('离线','Offline')}}</small><small class="block text-slate-500">{{device.canControl?t('可申请控制','Control available'):t('仅观看','View only')}}</small></span></button>
        <button v-if="grid" class="ml-7 inline-flex items-center gap-2 rounded-lg px-2 py-1 text-xs text-blue-700 hover:bg-blue-100 dark:text-blue-300 dark:hover:bg-blue-950" :aria-pressed="gridIds.includes(device.id)" @click="toggle(device.id)"><Check v-if="gridIds.includes(device.id)" class="size-3.5"/><Circle v-else class="size-3.5"/>{{gridIds.includes(device.id)?t('已加入总控台','Added to console'):t('加入总控台','Add to console')}}</button>
      </article>
    </div>
  </aside>
</template>

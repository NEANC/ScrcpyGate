<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { LayoutGrid, Monitor, RefreshCw, Smartphone, Split, SunMoon } from '@lucide/vue'
import { ApiError, request } from '../api'
import { errorText, preference, session, t, toast, theme } from '../app'
import Account from '../components/Account.vue'
import Notifications from '../components/Notifications.vue'
import QualityPanel from './QualityPanel.vue'
import AlasPanel from './AlasPanel.vue'
import DeviceSidebar from './DeviceSidebar.vue'
import ViewerTile from './ViewerTile.vue'
import { canControlDevice, normalizeDevice, selectVisibleDevices, type MirrorDevice } from './model'
import { setTargets, type Viewer } from '../media'

type ViewMode = 'single' | 'grid' | 'split'
interface WorkbenchSnapshot{workbench_features?:Record<string,boolean>;workbench_layout?:{level1?:string[];level2?:string[]};workbench_alas_visible?:boolean;alas_enabled?:boolean}
const devices=ref<MirrorDevice[]>([]), selected=ref(''), gridIds=ref<string[]>([])
const loading=ref(true), failure=ref(''), mode=ref<ViewMode>((preference('scrcpygate-view-mode') as ViewMode)||'single')
const accountOpen=ref(false), sidebarOpen=ref(false), syncing=ref(false)
const qualityOpen=ref(false),alasOpen=ref(false),watchAuto=ref(preference('scrcpygate-watch-auto-control')==='1'),fullscreenAuto=ref(preference('scrcpygate-fullscreen-auto-control')!=='0')
const viewers=new Map<string,Viewer>(), busy=ref(false), rotation=ref(0), fps=ref(Number(preference('scrcpygate-grid-fps'))||1)
const features=ref<Record<string,boolean>>({}),level1=ref<string[]>(['watch','acquire','@alas','nav','keyboard','fullscreen','rotate','more']),level2=ref<string[]>(['shot','alt_keyboard','auto_control','text_input','reset_view','volume_up','volume_down']),alasEnabled=ref(false),workbenchAlasVisible=ref(false)
let timer:ReturnType<typeof setInterval>, sequence=0
const selectedDevice=computed(()=>devices.value.find(d=>d.id===selected.value))
const visibleGrid=computed(()=>selectVisibleDevices(gridIds.value,devices.value.map(d=>d.id)).map(id=>devices.value.find(d=>d.id===id)!).filter(d=>d.online===true&&d.permission).slice(0,8))
const visibleTiles=computed(()=>mode.value==='single'?(selectedDevice.value?[selectedDevice.value]:[]):visibleGrid.value)
const alasVisible=computed(()=>session.alas_visible&&workbenchAlasVisible.value&&alasEnabled.value)
const primaryActions=computed(()=>level1.value.filter(id=>features.value[id]!==false&&(id!=='@alas'||alasVisible.value)))
const extraActions=computed(()=>level2.value.filter(id=>features.value[id]!==false))

/** Loads the permission-scoped role menu and ALAS visibility snapshot. */
async function loadWorkbench(){try{const data=await request<WorkbenchSnapshot>('/api/workbench/snapshot');features.value=data.workbench_features??{};level1.value=data.workbench_layout?.level1??level1.value;level2.value=data.workbench_layout?.level2??level2.value;alasEnabled.value=data.alas_enabled===true;workbenchAlasVisible.value=data.workbench_alas_visible===true}catch{features.value={};alasEnabled.value=false;workbenchAlasVisible.value=false}}

/** Loads currently viewable devices and removes streams whose grants were revoked. */
async function refreshDevices(){
  const stamp=++sequence
  try{
    const payload=await request<{items?:Record<string,unknown>[];devices?:Record<string,unknown>[]}>('/api/devices',{query:{permission:'watch'}})
    if(stamp!==sequence)return
    const rows=payload.items??payload.devices??[]
    devices.value=rows.map(normalizeDevice).filter(d=>d.id&&d.permission)
    const ids=devices.value.map(d=>d.id)
    gridIds.value=selectVisibleDevices(gridIds.value,ids)
    if(!ids.includes(selected.value))selected.value=new URLSearchParams(location.search).get('device')&&ids.includes(new URLSearchParams(location.search).get('device')!)?new URLSearchParams(location.search).get('device')!:ids[0]??''
    if(!selected.value&&mode.value==='single')mode.value='grid'
    failure.value=''
  }catch(error){if(stamp===sequence){failure.value=errorText(error);if(error instanceof ApiError&&(error.status===401||error.status===403)){devices.value=[];gridIds.value=[];selected.value=''}}}finally{if(stamp===sequence)loading.value=false}
}

/** Changes layout while preserving device choices and the browser preference. */
function changeMode(next:ViewMode){mode.value=next;preference('scrcpygate-view-mode',next);sidebarOpen.value=false}

/** Chooses one device and updates the public deep link without a reload. */
function chooseDevice(id:string){selected.value=id;const url=new URL(location.href);url.searchParams.set('device',id);history.replaceState(null,'',url);sidebarOpen.value=false}

/** Keeps the multi-view set bounded to visible, authorized devices. */
function toggleGrid(id:string){gridIds.value=gridIds.value.includes(id)?gridIds.value.filter(x=>x!==id):[...gridIds.value,id].slice(-8)}

/** Registers viewers for synchronized touch only when the operator enables it. */
function updateSyncTargets(){setTargets(()=>syncing.value?visibleTiles.value.filter(canControlDevice).map(d=>viewers.get(d.id)).filter((v):v is Viewer=>Boolean(v?.owned)):[])}

/** Starts every currently selected tile that is still authorized. */
async function startAll(){busy.value=true;try{await Promise.all(visibleTiles.value.map(d=>viewers.get(d.id)?.start()))}finally{busy.value=false}}

/** Stops all active tile streams after confirmation. */
async function stopAll(){if(!window.confirm(t('停止当前所有投屏？','Stop all active streams?')))return;busy.value=true;try{await Promise.all([...viewers.values()].map(v=>v.stop()))}finally{busy.value=false}}

/** Requests control for eligible tiles, confirming a takeover for occupied devices. */
async function controlAll(){for(const d of visibleTiles.value){const viewer=viewers.get(d.id);if(!viewer||!canControlDevice(d)||viewer.owned)continue;const force=Boolean(d.controller);if(force&&!window.confirm(t('接管其他用户的控制权？','Take control from the current user?')))continue;try{await viewer.acquire(force,!force)}catch(error){toast(errorText(error),'error')}}updateSyncTargets()}

/** Changes the appearance preference immediately. */
function toggleTheme(){theme.value=theme.value==='dark'?'light':'dark'}

/** Persists the legacy watch-control preference key used by the existing workbench. */
function setWatchAuto(value:boolean){watchAuto.value=value;preference('scrcpygate-watch-auto-control',value?'1':'0')}

/** Persists the legacy fullscreen-control preference key used by the existing workbench. */
function setFullscreenAuto(value:boolean){fullscreenAuto.value=value;preference('scrcpygate-fullscreen-auto-control',value?'1':'0')}

onMounted(()=>{void refreshDevices();void loadWorkbench();timer=setInterval(()=>{void refreshDevices();void loadWorkbench()},15000);setTargets(()=>[]);if(new URLSearchParams(location.search).has('device'))mode.value='single'})
watch(()=>[session.username,session.role,session.is_admin,session.alas_visible],()=>void loadWorkbench())
onBeforeUnmount(()=>{sequence++;clearInterval(timer);setTargets(()=>[]);syncing.value=false;viewers.clear()})
</script>
<template>
  <main class="flex h-dvh min-h-[540px] overflow-hidden bg-slate-100 text-slate-900 dark:bg-slate-900 dark:text-slate-100">
    <div v-if="sidebarOpen" class="fixed inset-0 z-20 bg-slate-950/40 md:hidden" @click="sidebarOpen=false"/>
    <DeviceSidebar :class="{'max-md:-translate-x-full':!sidebarOpen}" :devices="devices" :selected="selected" :grid-ids="gridIds" :grid="mode!=='single'" :loading="loading" :error="failure" @select="chooseDevice" @toggle="toggleGrid"/>
    <section class="flex min-w-0 flex-1 flex-col">
      <header class="z-10 flex min-h-16 flex-wrap items-center gap-2 border-b border-slate-200 bg-white/90 px-3 py-2 backdrop-blur dark:border-slate-800 dark:bg-slate-950/90 sm:px-5">
        <button class="btn icon md:hidden" :aria-label="t('展开设备列表','Open devices')" @click="sidebarOpen=true"><Smartphone/></button>
        <div class="flex min-w-36 flex-1 items-center gap-2"><Monitor class="text-blue-600"/><div><h1 class="font-semibold leading-tight">{{t('投屏工作台','Mirror workbench')}}</h1><p class="text-xs text-slate-500">{{selectedDevice?.name??t('请选择设备','Choose a device')}}</p></div></div>
        <nav class="flex items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-900" :aria-label="t('视图布局','View layout')">
          <button class="btn tab" :class="{'active':mode==='single'}" :aria-pressed="mode==='single'" @click="changeMode('single')"><Monitor class="size-4"/><span class="hidden sm:inline">{{t('单屏','Single')}}</span></button>
          <button class="btn tab" :class="{'active':mode==='split'}" :aria-pressed="mode==='split'" @click="changeMode('split')"><Split class="size-4"/><span class="hidden sm:inline">{{t('分屏','Split')}}</span></button>
          <button class="btn tab" :class="{'active':mode==='grid'}" :aria-pressed="mode==='grid'" @click="changeMode('grid')"><LayoutGrid class="size-4"/><span class="hidden sm:inline">{{t('总控台','Console')}}</span></button>
        </nav>
        <div class="ml-auto flex items-center gap-1">
          <button class="btn" :disabled="busy||!visibleTiles.length" @click="startAll">{{t('全部截图','Start all')}}</button>
          <button class="btn" :disabled="busy" @click="stopAll">{{t('全部停止','Stop all')}}</button>
          <button class="btn" @click="qualityOpen=true">{{t('画面设置','Display settings')}}</button>
          <button v-if="alasVisible&&selectedDevice" class="btn" @click="alasOpen=!alasOpen">{{alasOpen?t('隐藏 ALAS','Hide ALAS'):t('ALAS','ALAS')}}</button>
          <a v-if="session.is_admin" class="btn" href="/admin">{{t('后台管理','Administration')}}</a>
          <button class="btn" :disabled="loading" :aria-label="t('刷新设备','Refresh devices')" @click="loading=true;refreshDevices()"><RefreshCw class="size-4"/></button>
          <button class="btn icon" :aria-label="t('切换主题','Toggle theme')" @click="toggleTheme"><SunMoon/></button>
          <Notifications/><button class="btn" @click="accountOpen=true">{{session.username}}</button>
        </div>
      </header>
      <details class="border-b border-slate-200 bg-white px-4 dark:border-slate-800 dark:bg-slate-950">
        <summary class="w-fit cursor-pointer py-2 text-xs font-semibold text-slate-500">{{t('投屏偏好','Casting preferences')}} · {{t('自动控制','Auto control')}}</summary>
        <div class="flex flex-wrap gap-x-6 gap-y-2 pb-3 text-sm"><label class="flex items-center gap-2"><input type="checkbox" :checked="watchAuto" @change="setWatchAuto(($event.target as HTMLInputElement).checked)"/>{{t('开始观看时获取空闲控制权','Acquire a free lease when watching starts')}}</label><label class="flex items-center gap-2"><input type="checkbox" :checked="fullscreenAuto" @change="setFullscreenAuto(($event.target as HTMLInputElement).checked)"/>{{t('全屏时获取空闲控制权','Acquire a free lease on fullscreen')}}</label><span class="text-slate-500">{{t('账户有效期','Account expiry')}} · {{session.expires_at?new Date(session.expires_at*1000).toLocaleDateString():t('长期有效','No expiration')}}</span></div>
      </details>
      <div class="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-2 dark:border-slate-800 dark:bg-slate-950">
        <label class="inline-flex items-center gap-2 text-sm"><input type="checkbox" :checked="syncing" :disabled="visibleTiles.length<2" @change="syncing=($event.target as HTMLInputElement).checked;updateSyncTargets()"/>{{t('同步控制','Synchronized control')}}</label>
        <button class="btn" :disabled="!visibleTiles.some(d=>canControlDevice(d))" @click="controlAll">{{t('选择可控窗口 / 获取控制','Control all eligible devices')}}</button>
        <label class="ml-auto flex items-center gap-2 text-sm text-slate-500">{{t('截图帧率','Screenshot FPS')}}<select v-model.number="fps" class="field w-20" @change="preference('scrcpygate-grid-fps',String(fps))"><option :value="1">1 fps</option><option :value="2">2 fps</option><option :value="5">5 fps</option><option :value="10">10 fps</option></select></label>
        <label class="flex items-center gap-2 text-sm text-slate-500">{{t('画面方向','Orientation')}}<select class="field" @change="rotation=($event.target as HTMLSelectElement).value==='portrait'?90:0;for(const viewer of viewers.values())viewer.setRotation(rotation)"><option value="portrait">{{t('统一竖屏','Portrait')}}</option><option value="device">{{t('跟随设备','Device')}}</option></select></label>
      </div>
      <div class="min-h-0 flex-1 overflow-auto p-3 sm:p-5">
        <p v-if="failure" class="mb-4 flex items-center justify-between rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200" role="alert">{{failure}}<button class="btn" @click="loading=true;refreshDevices()">{{t('重试','Retry')}}</button></p>
        <AlasPanel v-if="alasOpen&&alasVisible&&selectedDevice" class="mb-4" :device-id="selectedDevice.id"/>
        <div v-if="visibleTiles.length" class="grid items-start gap-4" :class="mode==='single'?'grid-cols-1':mode==='split'?'grid-cols-1 xl:grid-cols-2':'grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3'">
          <ViewerTile v-for="device in visibleTiles" :key="device.id" :device="device" :grid="mode!=='single'" :fps="fps" :orientation="rotation===90?'portrait':'device'" :watch-auto="watchAuto&&features.auto_control!==false" :fullscreen-auto="fullscreenAuto&&features.auto_control!==false" :actions="primaryActions" :more-actions="extraActions" @alas="alasOpen=true" @ready="viewers.set(device.id,$event);updateSyncTargets()" @control="updateSyncTargets" @disposed="viewers.delete($event);updateSyncTargets()"/>
        </div>
        <div v-else-if="!loading" class="mx-auto mt-20 max-w-md rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center dark:border-slate-700 dark:bg-slate-950"><Monitor class="mx-auto mb-3 text-slate-400"/><h2 class="font-semibold">{{t('等待设备数据','Waiting for devices')}}</h2><p class="mt-2 text-sm text-slate-500">{{t('从左侧选择在线设备，加入总控台即可并行查看。','Choose an online device or add devices to the console.')}}</p></div>
      </div>
    </section>
    <Account v-if="accountOpen" @close="accountOpen=false"/>
    <QualityPanel v-if="qualityOpen" @close="qualityOpen=false"/>
  </main>
</template>
<style scoped>
.btn{display:inline-flex;min-height:36px;align-items:center;justify-content:center;gap:7px;border:1px solid rgb(148 163 184 / .35);border-radius:10px;background:var(--panel,#fff);padding:7px 10px;font-size:12px;font-weight:600;color:inherit;transition:background .15s,border-color .15s}.btn:hover{background:rgb(148 163 184 / .12)}.btn:focus-visible{outline:2px solid #2563eb;outline-offset:2px}.btn:disabled{opacity:.45;cursor:not-allowed}.btn.icon{width:38px;padding:7px}.btn.tab{border-color:transparent;background:transparent;padding-inline:9px}.btn.tab.active{background:var(--panel,#fff);color:#2563eb;box-shadow:0 1px 4px #0f172a18}.field{border:1px solid rgb(148 163 184 / .35);border-radius:8px;background:var(--panel,#fff);padding:6px 8px;color:inherit}.field:focus-visible{outline:2px solid #2563eb;outline-offset:1px}
@media(max-width:640px){header>.ml-auto{width:100%;justify-content:flex-end}.btn{min-height:40px}.btn:not(.icon){padding-inline:8px}}
</style>

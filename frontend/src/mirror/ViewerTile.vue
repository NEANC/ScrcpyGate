<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { ArrowLeft, Camera, House, Keyboard, List, Maximize, RotateCw, Volume1, Volume2 } from '@lucide/vue'
import { createViewer, type Viewer } from '../media'
import type { MirrorDevice } from './model'
import { canControlDevice } from './model'
import { t, toast } from '../app'
import Dialog from '../components/Dialog.vue'

const props = defineProps<{device:MirrorDevice;grid?:boolean;fps?:number;orientation?:'portrait'|'device'}>()
const emit = defineEmits<{state:[state:string];control:[owned:boolean,owner?:string];ready:[viewer:Viewer];disposed:[id:string]}>()
const video = ref<HTMLVideoElement>()
const viewer = shallowRef<Viewer>()
const state = ref('idle')
const detail = ref('')
const owner = ref('')
const owned = ref(false)
const rotation = ref(0)
const textOpen=ref(false),textValue=ref(''),fullscreen=ref(false),screen=ref<HTMLElement>()
const statusText = computed(() => ({starting:t('正在连接','Connecting'),playing:t('正在观看','Live'),retrying:t('正在恢复','Reconnecting'),error:detail.value || t('连接失败','Connection failed'),idle:t('等待画面','Ready')}[state.value] ?? state.value))

/** Initializes exactly one media viewer for this mounted device tile. */
onMounted(() => {
  if (!video.value) return
  viewer.value = createViewer(video.value, {
    deviceId: props.device.id,
    grid: props.grid,
    fps: props.fps,
    onState: (next, message) => { state.value = next; detail.value = message ?? ''; emit('state', next) },
    onControl: (next, name) => { owned.value=next;owner.value = name ?? ''; emit('control', next, name) },
    onNotice: (message) => toast(message, 'error'),
  })
  emit('ready', viewer.value)
  document.addEventListener('fullscreenchange',syncFullscreen)
})

/** Requests a free lease only for devices whose current permissions allow control. */
async function acquire() {
  if (!viewer.value || !canControlDevice(props.device)) return
  try {
    const force=Boolean(owner.value||props.device.controller)
    if(force&&!window.confirm(t('接管其他用户的控制权？','Take control from the current user?')))return
    if (!await viewer.value.acquire(force, !force)) toast(t('控制权暂不可用','Control is unavailable'), 'info')
  } catch (error) { toast(error instanceof Error ? error.message : t('获取控制权失败','Could not acquire control'), 'error') }
}

/** Sends supported Android navigation and quick action key codes. */
function action(code:number){if(owned.value)viewer.value?.key(code)}

/** Rotates the local video in quarter-turn increments. */
function rotate(){rotation.value=rotation.value===-90?0:rotation.value===0?90:rotation.value===90?180:-90;viewer.value?.setRotation(rotation.value)}

/** Toggles native fullscreen for the device screen. */
async function toggleFullscreen(){if(!screen.value)return;try{if(document.fullscreenElement)await document.exitFullscreen();else await screen.value.requestFullscreen()}catch{toast(t('无法进入全屏','Fullscreen is unavailable'),'error')}}

/** Copies the currently rendered video frame to the system clipboard. */
async function screenshot(){if(!video.value?.videoWidth)return;const canvas=document.createElement('canvas');canvas.width=video.value.videoWidth;canvas.height=video.value.videoHeight;canvas.getContext('2d')?.drawImage(video.value,0,0);try{const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error('snapshot failed')),'image/png'));await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);toast(t('截图已复制','Screenshot copied'),'success')}catch{toast(t('截图复制失败，请检查剪贴板权限','Could not copy screenshot'),'error')}}

/** Sends text only after the user submits the dedicated text dialog. */
function sendText(){if(textValue.value&&owned.value)viewer.value?.text(textValue.value);textValue.value='';textOpen.value=false}

/** Releases the current lease before stopping the local viewer. */
async function stop() {
  if (!viewer.value) return
  viewer.value.release()
  await viewer.value.stop()
}

/** Applies a requested orientation to the media decoder. */
watch(() => props.orientation, (orientation) => {
  if (orientation === 'portrait') rotation.value = 90
  else rotation.value = 0
  viewer.value?.setRotation(rotation.value)
}, { immediate:true })

/** Revokes control immediately when the server removes permission. */
watch(() => [props.device.permission, props.device.canControl], () => {
    if (!canControlDevice(props.device)){viewer.value?.release();owned.value=false}
})

/** Destroys transport listeners and server viewer state when the tile leaves the page. */
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange',syncFullscreen)
  viewer.value?.release()
  viewer.value?.destroy()
  emit('disposed', props.device.id)
})

/** Mirrors the browser fullscreen state for accessible button labels. */
function syncFullscreen(){fullscreen.value=document.fullscreenElement===screen.value}

defineExpose({viewer, state, owned, owner, acquire, stop})
</script>

<template>
  <article class="tile" :class="{'is-live':state==='playing'}">
    <header><span class="device-mark">{{ device.name.slice(0,1).toUpperCase() }}</span><span class="device-copy"><strong>{{device.name}}</strong><small>{{device.model}} · {{device.online ? t('在线','Online') : t('不可用','Unavailable')}}</small></span><span class="state" :data-state="state">{{statusText}}</span></header>
    <div ref="screen" class="screen"><video ref="video" autoplay muted playsinline tabindex="0" :aria-label="t('设备画面','Device screen')+' '+device.name"/><div v-if="state!=='playing'" class="overlay"><span class="spinner" v-if="state==='starting'||state==='retrying'"/><span v-else>▣</span><strong>{{statusText}}</strong><small v-if="detail">{{detail}}</small><button v-if="state==='idle'||state==='error'" class="btn primary" :disabled="!device.permission||device.online!==true" @click="viewer?.start()">{{state==='error'?t('重试','Retry'):t('开始观看','Start watching')}}</button></div></div>
    <footer><span class="owner">{{owned?t('你正在控制','You control this device'):owner ? t('控制者','Controlled by')+' '+owner : t('仅观看','View only')}}</span><button v-if="state==='playing'" class="btn" :disabled="!device.canControl||!device.permission" @click="owned?viewer?.release():acquire()">{{owned?t('释放控制','Release control'):owner?t('接管控制','Take control'):t('获取控制','Get control')}}</button><button v-if="state!=='idle'" class="btn quiet" @click="stop">{{t('停止','Stop')}}</button></footer>
    <nav class="actions" :aria-label="t('设备控制','Device controls')"><button class="btn" :disabled="!owned" :aria-label="t('返回','Back')" @click="action(4)"><ArrowLeft/></button><button class="btn" :disabled="!owned" :aria-label="t('主页','Home')" @click="action(3)"><House/></button><button class="btn" :disabled="!owned" :aria-label="t('多任务','Tasks')" @click="action(187)"><List/></button><button class="btn" :disabled="!owned" :aria-label="t('音量降低','Volume down')" @click="action(25)"><Volume1/></button><button class="btn" :disabled="!owned" :aria-label="t('音量增加','Volume up')" @click="action(24)"><Volume2/></button><button class="btn" :disabled="!owned" @click="textOpen=true"><Keyboard/>{{t('文本','Text')}}</button><button class="btn" :disabled="state!=='playing'" @click="screenshot()"><Camera/></button><button class="btn" :disabled="state!=='playing'" @click="rotate()"><RotateCw/>{{rotation}}°</button><button class="btn" :disabled="state!=='playing'" @click="toggleFullscreen()"><Maximize/>{{fullscreen?t('退出全屏','Exit fullscreen'):t('全屏','Fullscreen')}}</button></nav>
    <Dialog v-if="textOpen" :title="t('发送文本到设备','Send text to device')" @close="textOpen=false"><form class="stack" @submit.prevent="sendText"><label class="field">{{t('文本内容','Text')}}<textarea v-model="textValue" autofocus rows="4"/></label><button class="btn primary" :disabled="!owned||!textValue">{{t('发送','Send')}}</button></form></Dialog>
  </article>
</template>

<style scoped>
.tile{min-width:0;overflow:hidden;border:1px solid var(--border);border-radius:16px;background:var(--panel);box-shadow:0 8px 28px #182a4710}.tile header,.tile footer{display:flex;align-items:center;gap:11px;padding:12px 14px}.tile header{border-bottom:1px solid var(--border)}.device-mark{display:grid;place-items:center;width:34px;height:34px;border-radius:10px;background:var(--soft);color:var(--primary);font-weight:700}.device-copy{display:grid;gap:2px;min-width:0;flex:1}.device-copy strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.device-copy small,.owner{color:var(--muted);font-size:12px}.state{padding:4px 8px;border-radius:20px;background:var(--bg);font-size:11px}.state[data-state=playing]{color:var(--success,#087a55);background:var(--success-soft,#e6f7f0)}.state[data-state=error]{color:var(--danger)}.screen{position:relative;display:grid;place-items:center;min-height:240px;max-height:72vh;aspect-ratio:16/10;background:#101722;overflow:hidden}.screen:fullscreen{width:100vw;height:100vh;max-height:none;aspect-ratio:auto}.screen video{display:block;width:100%;height:100%;object-fit:contain}.overlay{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;color:#fff;background:#101722b8;text-align:center;padding:20px}.overlay small{color:#ccd5e3}.overlay>span:not(.spinner){font-size:24px}.tile footer{min-height:57px}.owner{flex:1}.actions{display:flex;flex-wrap:wrap;gap:6px;padding:0 12px 12px}.btn{display:inline-flex;min-height:36px;align-items:center;justify-content:center;gap:6px;border:1px solid rgb(148 163 184 / .35);border-radius:9px;background:var(--panel,#fff);padding:6px 9px;color:inherit;font-size:12px}.btn:hover{background:rgb(148 163 184 / .12)}.btn:disabled{opacity:.45}.btn:focus-visible{outline:2px solid #2563eb;outline-offset:2px}.quiet{background:transparent}.field{display:grid;gap:6px}.field textarea{width:100%;resize:vertical;border:1px solid var(--border);border-radius:9px;background:var(--bg);padding:10px;color:inherit}.spinner{width:24px;height:24px;border:2px solid #ffffff50;border-top-color:white;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
</style>

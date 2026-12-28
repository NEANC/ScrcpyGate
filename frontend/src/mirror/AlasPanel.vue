<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { Bot, Pencil, Play, RefreshCw, Square } from '@lucide/vue'
import { request } from '../api'
import { errorText, t, toast } from '../app'
import Dialog from '../components/Dialog.vue'
import AlasEditor from '../resources/AlasEditor.vue'

interface Assignment{config_name:string;can_run:boolean;can_edit:boolean;is_default:boolean}
interface State{status?:string;task?:string;detail?:string;can_run?:boolean;can_edit?:boolean}
const props=defineProps<{deviceId:string}>()
const configs=ref<Assignment[]>([]),selected=ref(''),status=ref<State>({}),loading=ref(false),busy=ref(false),error=ref(''),editing=ref(false)
let revision=0,timer:ReturnType<typeof setInterval>
const label=(state:string)=>({running:t('运行中','Running'),stopped:t('已停止','Stopped'),idle:t('空闲','Idle'),starting:t('启动中','Starting'),stopping:t('停止中','Stopping'),error:t('异常','Error'),unknown:t('未知','Unknown'),unbound:t('未绑定','Unbound')}[state]??state)

/** Reads only ALAS bindings visible for the selected device. */
async function load(){const stamp=++revision;loading.value=true;error.value='';try{const data=await request<{configs:Assignment[];default_config?:string}>('/api/alas/configs',{query:{device_id:props.deviceId}});if(stamp!==revision)return;configs.value=data.configs??[];if(!configs.value.some(c=>c.config_name===selected.value))selected.value=configs.value.find(c=>c.config_name===data.default_config)?.config_name??configs.value[0]?.config_name??'';if(selected.value)await refresh(stamp)}catch(e){if(stamp===revision)error.value=errorText(e)}finally{if(stamp===revision)loading.value=false}}

/** Refreshes one selected instance without allowing stale device responses. */
async function refresh(stamp=revision){if(!selected.value)return;try{const data=await request<State>('/api/alas/status',{query:{device_id:props.deviceId,config:selected.value}});if(stamp===revision)status.value=data}catch(e){if(stamp===revision)error.value=errorText(e)}}

/** Submits an explicitly confirmed ALAS operation, then reads the resulting status. */
async function run(action:'start'|'stop'|'restart'){if(busy.value||!selected.value)return;if(action==='stop'&&!window.confirm(t('停止当前 ALAS 任务？','Stop the current ALAS task?')))return;busy.value=true;try{const result=await request<{ok?:boolean;error?:string}>('/api/alas/toggle',{method:'POST',body:{config_name:selected.value,device_id:props.deviceId,action}});if(result.ok===false)throw new Error(result.error||t('操作失败','Operation failed'));toast(t('ALAS 操作已提交','ALAS operation submitted'),'success');await refresh()}catch(e){error.value=errorText(e)}finally{busy.value=false}}

watch(()=>props.deviceId,()=>{revision++;configs.value=[];selected.value='';status.value={};void load()},{immediate:true})
watch(selected,()=>{if(selected.value)void refresh()})
onBeforeUnmount(()=>{revision++;clearInterval(timer)})
timer=setInterval(()=>{if(!document.hidden)void refresh()},30000)
</script>
<template>
  <section class="alas-card">
    <header><span class="icon"><Bot/></span><span class="heading"><strong>{{t('ALAS 运行管理','ALAS runtime')}}</strong><small>{{deviceId}}</small></span><button class="btn" :disabled="loading" @click="load"><RefreshCw/>{{t('刷新','Refresh')}}</button></header>
    <p v-if="error" class="error" role="alert">{{error}}</p>
    <p v-else-if="loading&&!configs.length" class="muted">{{t('正在读取绑定配置…','Loading assigned configs…')}}</p>
    <p v-else-if="!configs.length" class="muted">{{t('此设备没有可访问的 ALAS 配置','No accessible ALAS configuration')}}</p>
    <template v-else>
      <div class="toolbar"><label class="field">{{t('配置','Configuration')}}<select v-model="selected"><option v-for="item in configs" :key="item.config_name" :value="item.config_name">{{item.config_name}}</option></select></label><span class="status" :data-state="status.status">{{label(status.status??'unknown')}}<small v-if="status.task"> · {{status.task}}</small></span></div>
      <p v-if="status.detail" class="muted">{{status.detail}}</p>
      <div class="actions"><button class="btn primary" :disabled="busy||!configs.find(c=>c.config_name===selected)?.can_run||['running','starting','stopping'].includes(status.status??'')" @click="run('start')"><Play/>{{t('启动','Start')}}</button><button class="btn" :disabled="busy||!configs.find(c=>c.config_name===selected)?.can_run||status.status!=='running'" @click="run('stop')"><Square/>{{t('停止','Stop')}}</button><button v-if="configs.find(c=>c.config_name===selected)?.can_edit" class="btn" @click="editing=true"><Pencil/>{{t('编辑配置','Edit configuration')}}</button></div>
    </template>
    <Dialog v-if="editing&&selected" :title="selected" wide @close="editing=false"><AlasEditor :config="selected" :device-id="deviceId"/></Dialog>
  </section>
</template>
<style scoped>
.alas-card{display:grid;gap:12px;border:1px solid var(--border);border-radius:14px;background:var(--panel);padding:14px}.alas-card header,.heading,.toolbar,.actions{display:flex;align-items:center;gap:10px}.alas-card header{border-bottom:1px solid var(--border);padding-bottom:11px}.icon{display:grid;place-items:center;width:35px;height:35px;border-radius:10px;background:var(--soft);color:var(--primary)}.heading{flex:1;align-items:flex-start;flex-direction:column;gap:2px}.heading small,.muted{color:var(--muted);font-size:12px}.toolbar{flex-wrap:wrap}.field{display:grid;gap:4px;font-size:12px;color:var(--muted)}select{min-width:180px;min-height:36px;border:1px solid var(--border);border-radius:8px;background:var(--panel);padding:6px;color:inherit}.status{border-radius:20px;background:var(--soft);padding:7px 10px;font-size:12px}.status[data-state=running]{color:var(--success,#087a55)}.status[data-state=error]{color:var(--danger)}.actions{flex-wrap:wrap}.btn{display:inline-flex;min-height:36px;align-items:center;gap:6px;border:1px solid var(--border);border-radius:9px;background:var(--panel);padding:6px 10px;color:inherit}.primary{background:var(--primary);color:white}.btn:disabled{opacity:.5}.error{color:var(--danger)}
</style>

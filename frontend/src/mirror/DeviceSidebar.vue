<script setup lang="ts">
import { computed } from 'vue';
import { Bot, CalendarDays, ChevronDown, MonitorSmartphone, PanelLeftClose, Plus, Settings, SlidersHorizontal } from '@lucide/vue';
import { dateTime, session, t } from '../app';
import OrderList from './OrderList.vue';
import { alasStatus, deviceStatus, type MirrorDevice, type Instance, type Layout } from './model';

const props = defineProps<{
  devices: MirrorDevice[];
  selected: string;
  linked: string[];
  drawer: boolean;
  instances: Instance[];
  current: string;
  mode: Layout;
  alas: boolean;
  loading: boolean;
}>();
defineEmits<{
  select: [id: string]; instance: [item: Instance]; split: []; close: []; quality: []; alasSettings: []; account: [];
}>();
const multiSelect = computed(() => props.mode === 'split' && session.is_admin);
const choosing = computed(() => props.drawer && multiSelect.value);
const rows = computed(() => Object.fromEntries(props.devices.map((d) => [d.id, d])));
const configs = computed(() => Object.fromEntries(props.instances.map((c) => [c.config_name, c])));

function controlLabel(device: MirrorDevice) {
  if (!device.online) return t('暂不可用', 'Unavailable');
  if (!device.permission || !device.canControl) return t('仅观看', 'View only');
  return device.controller ? t('有控制权限', 'Control permitted') : t('可获取控制', 'Control available');
}

const expiry = computed(() => {
  const end = session.expires_at;
  const label = t('账户有效期', 'Account expiry') + ' · ' + (end ? dateTime(end) : t('长期有效', 'No expiration'));
  if (!end) return { label };
  const days = Math.ceil((end * 1000 - Date.now()) / 86400000);
  if (days > 7) return { label };
  const text = days <= 0 ? t('过期', 'Exp.') : t(days + '天', days + 'd');
  return { label, text, state: days <= 3 ? 'urgent' : 'warn' };
});

</script>
<template>
  <aside class="flex shrink-0 flex-col" :aria-label="t('设备与实例', 'Devices and instances')">
    <div class="lists">
      <h2 :class="{ choosing }">
        {{ t('设备', 'Devices') }}
        <span v-if="choosing" aria-live="polite">{{ t('已选 ' + linked.length + ' 台', linked.length + ' selected') }}</span>
        <span v-else>{{ devices.length }}{{ t(' 台', '') }}</span>
        <a v-if="session.is_admin" href="/devices?add=1" :aria-label="t('添加设备', 'Add device')">
          <Plus />
        </a>
        <button v-if="choosing" class="close-side done" @click="$emit('close')">{{ t('完成', 'Done') }}</button>
        <button v-else class="close-side" :aria-label="t('关闭侧栏', 'Close sidebar')" @click="$emit('close')">
          <PanelLeftClose />
        </button>
      </h2>
      <p v-if="!devices.length" class="muted p-3">
        {{ loading ? t('加载中…', 'Loading…') : t('暂无可访问设备', 'No accessible devices') }}
      </p>
      <OrderList :ids="devices.map((d) => d.id)" :scope="['devices']" v-slot="{ id }">
        <button
          class="row"
          :data-device="id"
          :aria-pressed="multiSelect ? linked.includes(id) : mode !== 'alas' && selected === id"
          @click="$emit('select', id)"
        >
          <span class="icon"><MonitorSmartphone /></span>
          <strong :title="rows[id].name">{{ rows[id].name }}</strong>
          <small :title="rows[id].controller || controlLabel(rows[id])">{{ controlLabel(rows[id]) }}</small>
          <span class="state" :class="rows[id].online ? 'online' : 'offline'" :title="deviceStatus(rows[id])">{{ deviceStatus(rows[id]) }}</span>
        </button>
      </OrderList>
      <template v-if="alas">
        <h2>
          {{ t('ALAS 实例', 'ALAS instances') }}
          <span>{{ instances.length }}</span>
          <button class="split" data-layout="split" :aria-pressed="mode === 'split'" @click="$emit('split')">
            {{ mode === 'split' ? t('退出联动', 'Exit split') : t('联动模式', 'Split') }}
          </button>
        </h2>
        <p v-if="!instances.length" class="muted p-3">{{ t('暂无绑定配置', 'No bound configurations') }}</p>
        <OrderList
          :ids="instances.map((c) => c.config_name)"
          :scope="['alas', session.is_admin ? '' : selected]"
          v-slot="{ id }"
        >
          <button class="row" :data-config="id" :aria-pressed="current === id" @click="$emit('instance', configs[id])">
            <span class="icon"><Bot /></span>
            <strong :title="id">{{ id }}</strong>
            <small :title="configs[id].task || configs[id].device_name">
              {{ configs[id].status ? configs[id].task || t('无任务', 'No task') : configs[id].device_name }}
            </small>
            <span v-if="configs[id].status" class="state" :data-state="configs[id].status" :title="dateTime(configs[id].checked_at)">
              {{ alasStatus(configs[id].status) }}
            </span>
          </button>
        </OrderList>
      </template>
    </div>
    <div class="shortcuts">
      <button @click="$emit('quality')"><SlidersHorizontal />{{ t('画面设置', 'Quality') }}</button>
      <button v-if="alas" @click="$emit('alasSettings')"><Bot />{{ t('ALAS 设置', 'ALAS settings') }}</button>
    </div>
    <div class="side-options">
      <details>
        <summary><Settings />{{ t('投屏偏好', 'Mirror preferences') }}<ChevronDown /></summary>
        <div class="preferences">
          <slot name="preferences" />
        </div>
      </details>
      <button class="expiry" :data-state="expiry.state" :title="expiry.label" :aria-label="expiry.label" @click="$emit('account')">
        <template v-if="expiry.text">{{ expiry.text }}</template>
        <CalendarDays v-else />
      </button>
    </div>
  </aside>
</template>
<style scoped>
aside {
  min-height: 0;
  padding: 6px 10px 10px;
  gap: 8px;
  overflow-y: auto;
  background: var(--bg);
  border-right: 1px solid var(--border);
  font-size: var(--ui-font);
}
.lists {
  flex: 1;
  min-height: 116px;
  overflow-y: auto;
  scrollbar-width: thin;
}
.lists:has(.split) { min-height: 220px; }
h2 {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-left: 10px;
  margin: 0 0 4px;
  font-size: var(--ui-meta);
  font-weight: var(--ui-weight);
  color: color-mix(in srgb, var(--text) 75%, transparent);
}
h2.choosing {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg);
}
.close-side.done {
  width: auto;
  min-width: 48px;
  color: var(--primary);
  background: var(--soft);
}
h2 span {
  margin-right: auto;
  color: var(--muted);
  font-size: var(--ui-meta);
  font-weight: 400;
}
h2 a, .close-side {
  display: grid;
  place-items: center;
  width: 30px;
  height: 36px;
  border-radius: 8px;
  color: inherit;
}
.close-side { width: 36px; }
.close-side svg { width: 20px; height: 20px; }
ul + h2 { margin: 14px 0 6px; }
.split {
  border-radius: 8px;
  background: var(--segment);
  color: var(--text);
  font-size: var(--ui-meta);
  min-height: 30px;
  padding: 0 10px;
}
.split[aria-pressed='true'] {
  background: var(--soft);
  color: var(--primary);
}
.row, .shortcuts button, .expiry {
  min-width: 0;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 12px;
  flex: none;
}
h2 a:hover, .close-side:hover, .shortcuts button:hover, summary:hover, .expiry:hover, .row:enabled:hover {
  background: var(--hover);
}
.row {
  display: grid;
  width: 100%;
  grid-template-columns: 32px minmax(0, 1fr) fit-content(46%);
  align-items: center;
  gap: 2px 9px;
  padding: 10px;
  text-align: left;
  transition: background-color .14s, border-color .14s;
}
.row[aria-pressed='true'], .row[aria-pressed='true']:hover {
  background: color-mix(in srgb, var(--blue) 13%, var(--panel));
  border-color: var(--blue);
}
.icon {
  grid-row: 1 / 3;
  display: grid;
  place-items: center;
  height: 32px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--text) 5%, transparent);
}
.icon svg { width: 18px; height: 18px; }
.row[aria-pressed='true'] .icon { color: white; background: var(--blue); }
.row strong, small, .state {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.row strong { font-size: var(--ui-font); line-height: 18px; font-weight: 600; }
small, .state { color: var(--muted); font-size: var(--ui-meta); line-height: 15px; }
small { grid-column: 2; }
.state { grid-area: 1 / 3 / 3 / 4; min-width: 0; }
.state::before {
  content: '';
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-right: 5px;
  vertical-align: middle;
  border-radius: 50%;
  background: currentColor;
}
.online, .state[data-state='running'] { color: var(--success); }
.offline::before { background: var(--danger); }
.state:is([data-state='error'], [data-state='disconnected']) { color: var(--danger); }
.shortcuts, .shortcuts button, summary, .expiry {
  display: flex;
  align-items: center;
  gap: 8px;
}
.shortcuts { gap: 6px; }
.shortcuts button {
  flex: 1;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  font-weight: 600;
}
.side-options {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 44px;
  gap: 6px;
  flex: none;
  min-width: 0;
}
details {
  grid-area: 1 / 1 / 2 / 3;
  min-width: 0;
}
summary {
  margin-right: 50px;
  min-height: 42px;
  padding: 0 9px;
  border: 1px solid var(--border);
  background: var(--panel);
  list-style: none;
  cursor: pointer;
  border-radius: 11px;
}
summary::-webkit-details-marker { display: none; }
summary svg:last-child { margin-left: auto; }
details[open] summary svg:last-child { transform: rotate(180deg); }
.preferences { margin: 4px 0 0; padding: 0 10px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; }
.expiry {
  grid-area: 1 / 2;
  align-self: start;
  justify-content: center;
  min-height: 42px;
  color: var(--muted);
  font-weight: 600;
}
.expiry[data-state='urgent'] { color: var(--danger); }
.expiry[data-state='warn'] { color: var(--warning); }
@media (max-height: 420px) {
  .lists:has(.split) { min-height: 112px; }
}
@media (max-height: 680px) {
  .row { padding-block: 5px; }
}
@media (max-width: 640px), (pointer: coarse) {
  h2 a, .close-side { width: 44px; height: 44px; }
  .split, .shortcuts button, .expiry, summary { min-height: 44px; }
}
</style>

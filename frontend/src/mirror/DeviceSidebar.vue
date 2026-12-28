<script setup lang="ts">
import { computed } from 'vue';
import { Bot, Columns2, MonitorSmartphone, Plus, X } from '@lucide/vue';
import { dateTime, session, t } from '../app';
import Brand from '../components/Brand.vue';
import OrderList from './OrderList.vue';
import { alasStatus, deviceStatus, type MirrorDevice, type Instance, type Layout } from './model';

const props = defineProps<{
  devices: MirrorDevice[];
  selected: string;
  linked: string[];
  instances: Instance[];
  current: string;
  mode: Layout;
  alas: boolean;
  loading: boolean;
}>();
defineEmits<{ select: [id: string]; instance: [item: Instance]; split: []; close: [] }>();
const rows = computed(() => Object.fromEntries(props.devices.map((d) => [d.id, d])));
const configs = computed(() => Object.fromEntries(props.instances.map((c) => [c.config_name, c])));
</script>
<template>
  <aside class="flex shrink-0 flex-col bg-panel" :aria-label="t('设备与实例', 'Devices and instances')">
    <header class="flex items-center justify-between gap-2 p-5">
      <Brand />
      <button class="close-side" :aria-label="t('关闭侧栏', 'Close sidebar')" @click="$emit('close')">
        <X />
      </button>
    </header>
    <div class="min-h-0 grow overflow-y-auto px-3 pb-5">
      <h2>
        <MonitorSmartphone />
        {{ t('设备', 'Devices') }}
        <span>{{ devices.length }}</span>
        <a v-if="session.is_admin" class="ml-auto" href="/devices" :aria-label="t('添加设备', 'Add device')">
          <Plus />
        </a>
      </h2>
      <p v-if="!devices.length" class="muted p-3">
        {{ loading ? t('加载中…', 'Loading…') : t('暂无可访问设备', 'No accessible devices') }}
      </p>
      <OrderList :ids="devices.map((d) => d.id)" :scope="['devices']" v-slot="{ id }">
        <button
          class="row"
          :data-device="id"
          :aria-pressed="mode === 'single' ? selected === id : mode === 'split' && linked.includes(id)"
          @click="$emit('select', id)"
        >
          <i :class="{ online: rows[id].online }" />
          <span>
            <strong>{{ rows[id].name }}</strong>
            <small>
              {{ deviceStatus(rows[id]) }} ·
              {{
                rows[id].controller ||
                (!rows[id].canControl ? t('仅观看', 'View only') : t('可申请控制', 'Control available'))
              }}
            </small>
          </span>
        </button>
      </OrderList>
      <template v-if="alas">
        <h2>
          <Bot />
          {{ t('ALAS 实例', 'ALAS instances') }}
          <button class="link ml-auto" data-layout="split" :aria-pressed="mode === 'split'" @click="$emit('split')">
            <Columns2 />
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
            <Bot />
            <span>
              <strong>{{ id }}</strong>
              <small v-if="configs[id].status" :title="dateTime(configs[id].checked_at)">
                {{ alasStatus(configs[id].status) }}
                <template v-if="configs[id].task">· {{ configs[id].task }}</template>
              </small>
              <small v-else-if="configs[id].device_name">{{ configs[id].device_name }}</small>
            </span>
          </button>
        </OrderList>
      </template>
    </div>
    <a v-if="session.is_admin" href="/admin" class="admin">
      {{ t('后台管理', 'Administration') }}
      <span>↗</span>
    </a>
  </aside>
</template>
<style scoped>
h2 {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  color: var(--muted);
  padding: 15px 8px 11px;
}
ul + h2 {
  margin-top: 18px;
  border-top: 1px solid var(--border);
}
.link {
  display: flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  color: var(--primary);
  padding: 6px;
}
.link[aria-pressed='true'] {
  background: var(--soft);
  border-radius: 7px;
}
.row {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  gap: 12px;
  border-radius: 10px;
  text-align: left;
  padding: 11px;
}
.row[aria-pressed='true'] {
  color: var(--primary);
  background: var(--soft);
}
.row span {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.row strong,
small {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.row i {
  background: var(--muted);
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: none;
}
.row i.online {
  background: #12b981;
  box-shadow: 0 0 0 3px #12b9811f;
}
small {
  color: var(--muted);
}
.close-side {
  display: none;
}
.admin {
  padding: 17px 22px;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  font-weight: 600;
}
@media (max-width: 900px) {
  .close-side {
    display: block;
    padding: 8px;
  }
}
</style>

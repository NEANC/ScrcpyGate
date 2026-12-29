<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ArrowDown, ArrowUp, RotateCcw, Save } from '@lucide/vue';
import { request } from '../api';
import { errorText, t, toast } from '../app';

interface MenuItem {
  id: string;
  label: string;
  hint?: string;
  group: string;
  parent?: string;
  anchor?: boolean;
  container?: boolean;
  default_enabled?: boolean;
}
interface MenuGroup {
  id: string;
  label: string;
  hint?: string;
  items: MenuItem[];
}
interface Role {
  id: string;
  label: string;
}
interface Layout {
  level1: string[];
  level2: string[];
}
interface Model {
  roles: Role[];
  groups: MenuGroup[];
  features: Record<string, Record<string, boolean>>;
  layout: Record<string, Layout>;
  default_layout: Record<string, Layout>;
  alas_anchor: string;
}
const model = ref<Model>();
const saved = ref('');
const role = ref('');
const busy = ref(false);
const failure = ref('');
const changed = computed(
  () =>
    !!model.value &&
    JSON.stringify({
      features: model.value.features,
      layout: model.value.layout,
    }) !== saved.value,
);
const dock = computed(() => model.value?.groups.find((group) => group.id === 'dock')?.items ?? []);

// Load role-specific switches and menu positions from the established workbench API.
async function load() {
  busy.value = true;
  failure.value = '';
  try {
    model.value = await request<Model>('/api/admin/workbench');
    role.value = model.value.roles[0]?.id ?? '';
    saved.value = JSON.stringify({ features: model.value.features, layout: model.value.layout });
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Resolve an item to its configured level or the hidden pool.
function placement(id: string) {
  const layout = model.value?.layout[role.value];
  if (layout?.level1.includes(id)) return 'level1';
  if (layout?.level2.includes(id)) return 'level2';
  return 'pool';
}

// Move one dock action while keeping the other menu level order intact.
function place(id: string, next: string) {
  const layout = model.value!.layout[role.value];
  layout.level1 = layout.level1.filter((value) => value !== id);
  layout.level2 = layout.level2.filter((value) => value !== id);
  if (next === 'level1') layout.level1.push(id);
  if (next === 'level2') layout.level2.push(id);
}

// Reorder a menu action using accessible buttons beside drag-independent controls.
function move(id: string, level: 'level1' | 'level2', offset: number) {
  const items = model.value!.layout[role.value][level];
  const from = items.indexOf(id),
    to = from + offset;
  if (from < 0 || to < 0 || to >= items.length) return;
  items.splice(from, 1);
  items.splice(to, 0, id);
}

// Save switches and menu positions atomically through the Go workbench API.
async function save() {
  if (!model.value || !changed.value || busy.value) return;
  busy.value = true;
  failure.value = '';
  try {
    model.value = await request<Model>('/api/admin/workbench', {
      method: 'PUT',
      body: {
        features: model.value.features,
        layout: model.value.layout,
      },
    });
    saved.value = JSON.stringify({ features: model.value.features, layout: model.value.layout });
    toast(t('投屏工作台设置已保存', 'Workbench settings saved'), 'success');
  } catch (e) {
    failure.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

// Restore the server-provided menu order and the documented default visibility for one role.
function resetRole() {
  const defaults = model.value!;
  const menu = defaults.default_layout[role.value];
  defaults.layout[role.value] = structuredClone(menu);
  const switches: Record<string, boolean> = {};
  for (const group of defaults.groups)
    for (const item of group.items) {
      if (!item.anchor) switches[item.id] = item.default_enabled !== false;
    }
  defaults.features[role.value] = switches;
}

// Restore the original unsaved snapshot without another network request.
function undo() {
  if (!model.value || !saved.value) return;
  const original = JSON.parse(saved.value) as Pick<Model, 'features' | 'layout'>;
  model.value.features = original.features;
  model.value.layout = original.layout;
}
onMounted(() => {
  void load();
});
</script>
<template>
  <div class="page">
    <header class="page-head">
      <div>
        <h1>{{ t('投屏管理', 'Workbench') }}</h1>
        <p>
          {{
            t(
              '按角色设置工作台功能与菜单位置，不改变设备权限。',
              'Set feature visibility and menu positions per role. Device permissions are unchanged.',
            )
          }}
        </p>
      </div>
    </header>
    <p v-if="failure" class="error" role="alert">{{ failure }}</p>
    <template v-if="model">
      <nav class="tabs" :aria-label="t('角色', 'Roles')">
        <button
          v-for="item in model.roles"
          :key="item.id"
          type="button"
          :class="{ active: role === item.id }"
          :aria-pressed="role === item.id"
          @click="role = item.id"
        >
          {{ t(item.label, item.id === 'admin' ? 'Administrator' : 'User') }}
          <small>{{ model.layout[item.id]?.level1.length }} / {{ model.layout[item.id]?.level2.length }}</small>
        </button>
      </nav>
      <section v-if="dock.length" class="card stack">
        <h2>{{ t('菜单预览', 'Menu preview') }}</h2>
        <div class="preview">
          <span v-for="id in model.layout[role]?.level1" :key="id" class="item">
            {{ t(dock.find((item) => item.id === id)?.label || id) }}
          </span>
        </div>
        <details>
          <summary>{{ t('更多菜单', 'More menu') }} · {{ model.layout[role]?.level2.length }}</summary>
          <div class="toolbar pt-3">
            <span v-for="id in model.layout[role]?.level2" :key="id" class="item">
              {{ t(dock.find((item) => item.id === id)?.label || id) }}
            </span>
          </div>
        </details>
      </section>
      <div class="stack">
        <section v-for="group in model.groups" :key="group.id" class="card options">
          <header>
            <h2>{{ t(group.label) }}</h2>
            <p v-if="group.hint" class="muted">{{ t(group.hint) }}</p>
          </header>
          <div
            v-for="item in group.items"
            :key="item.id"
            class="setting"
          >
            <div>
              <b>{{ t(item.label) }}</b>
              <small v-if="item.hint" class="block text-muted">{{ t(item.hint) }}</small>
            </div>
            <template v-if="group.id === 'dock'">
              <div class="actions">
                <select
                  :value="placement(item.id)"
                  :disabled="busy || item.anchor || item.container"
                  :aria-label="t('菜单位置', 'Menu placement') + ' · ' + t(item.label)"
                  @change="place(item.id, ($event.target as HTMLSelectElement).value)"
                >
                  <option value="level1">{{ t('一级菜单', 'Toolbar') }}</option>
                  <option value="level2">{{ t('更多菜单', 'More menu') }}</option>
                  <option value="pool">{{ t('隐藏', 'Hidden') }}</option>
                </select>
                <button
                  class="btn icon"
                  :disabled="busy || item.anchor || item.container || placement(item.id) === 'pool'"
                  :aria-label="t('上移', 'Move up') + ' · ' + t(item.label)"
                  @click="move(item.id, placement(item.id) as 'level1' | 'level2', -1)"
                >
                  <ArrowUp />
                </button>
                <button
                  class="btn icon"
                  :disabled="busy || item.anchor || item.container || placement(item.id) === 'pool'"
                  :aria-label="t('下移', 'Move down') + ' · ' + t(item.label)"
                  @click="move(item.id, placement(item.id) as 'level1' | 'level2', 1)"
                >
                  <ArrowDown />
                </button>
              </div>
            </template>
            <label v-else class="toolbar">
              <span class="sr-only">{{ t(item.label) }}</span>
              <input
                v-if="!item.anchor"
                v-model="model.features[role][item.id]"
                class="switch"
                type="checkbox"
                role="switch"
                :disabled="busy"
              />
              <span v-else class="tag">{{ t('固定显示', 'Always shown') }}</span>
            </label>
          </div>
        </section>
      </div>
      <footer class="card flex flex-wrap items-center justify-end gap-3">
        <span class="muted mr-auto" role="status">
          {{ changed ? t('有未保存的修改', 'Unsaved changes') : t('设置已同步', 'Up to date') }}
        </span>
        <button class="btn" :disabled="busy || !changed" @click="undo">{{ t('撤销修改', 'Undo') }}</button>
        <button class="btn" :disabled="busy" @click="resetRole">
          <RotateCcw />
          {{ t('重置当前角色', 'Reset role') }}
        </button>
        <button class="btn primary" :disabled="busy || !changed" @click="save">
          <Save />
          {{ t('保存全部更改', 'Save changes') }}
        </button>
      </footer>
    </template>
    <div v-else-if="!failure" class="card empty" role="status">{{ t('正在加载设置…', 'Loading settings…') }}</div>
  </div>
</template>
<style scoped>
.preview, .setting { display: flex; align-items: center; gap: 8px; }
.preview { background: var(--bg); padding: 20px 10px; border-radius: 12px; justify-content: center; flex-wrap: wrap; }
.item { background: var(--panel); padding: 7px 10px; border-radius: 8px; box-shadow: var(--shadow); font-weight: var(--ui-weight); }
.options { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 410px), 1fr)); column-gap: 24px; }
.options header { grid-column: 1/-1; margin-bottom: 12px; }
.setting { padding: 12px 0; justify-content: space-between; border-top: 1px solid var(--border); flex-wrap: wrap; }
.setting > div:first-child { flex: 1 1 190px; }
.setting .actions { gap: 4px; }
.setting select { width: auto; padding: 5px 8px; min-height: 34px; }
summary { cursor: pointer; }
</style>

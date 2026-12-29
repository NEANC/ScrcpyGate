<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { MonitorUp, Menu, PanelLeftClose, PanelLeftOpen, ChevronRight, X } from '@lucide/vue';
import { site, session, t, preference } from '../app';
import { admin, navigation } from '../navigation';
import Preferences from './Preferences.vue';
import Notifications from './Notifications.vue';

defineEmits<{ account: [] }>();
const compact = ref(preference('scrcpygate-admin-compact') === '1');
const mobile = ref<HTMLDialogElement>();
const narrow = matchMedia('(max-width:900px)');
const small = ref(narrow.matches);
// Return focus and release modal inertness on orientation changes.
function resize() {
  mobile.value?.close();
  small.value = narrow.matches;
}
narrow.addEventListener('change', resize);
onBeforeUnmount(() => narrow.removeEventListener('change', resize));
const groups = [
  { title: () => t('工作台', 'Workspace'), items: navigation.slice(0, 1) },
  { title: () => t('资源管理', 'Resources'), items: navigation.slice(1, 5) },
  { title: () => t('系统', 'System'), items: navigation.slice(5) },
];

// Desktop density is independent from the mobile menu state.
function collapse() {
  compact.value = !compact.value;
  preference('scrcpygate-admin-compact', compact.value ? '1' : '0');
}
</script>
<template>
  <div class="console grid h-dvh" :class="{ compact }">
    <header class="flex items-center bg-panel">
      <button class="btn icon menu" :aria-label="t('菜单', 'Menu')" @click="mobile?.showModal()">
        <Menu />
      </button>
      <div class="crumb">
        <a href="/mirror">{{ t('首页', 'Home') }}</a>
        <ChevronRight />
        <a href="/admin">{{ t('管理后台', 'Administration') }}</a>
        <template v-if="admin?.path !== '/admin'">
          <ChevronRight />{{ admin?.title() }}
        </template>
      </div>
      <div class="actions">
        <Preferences expanded />
        <Notifications />
        <button
          class="identity"
          :title="session.username"
          :aria-label="t('账户设置', 'Account settings')"
          @click="$emit('account')"
        >
          <b>{{ session.username.slice(0, 1).toUpperCase() }}</b>
          <span class="max-w-[130px] truncate">{{ session.username }}<small>{{ t('管理员', 'Admin') }}</small></span>
        </button>
      </div>
    </header>
    <aside class="rail bg-panel"></aside>
    <dialog ref="mobile" class="drawer" @click.self="mobile?.close()" :aria-label="t('菜单', 'Menu')">
      <button class="btn icon drawer-close" @click="mobile?.close()" :aria-label="t('关闭', 'Close')">
        <X />
      </button>
    </dialog>
    <Teleport defer :to="small ? '.drawer' : '.rail'">
      <nav
        class="navigation flex h-full flex-col gap-3 overflow-auto bg-panel p-2.5"
        aria-label="ScrcpyGate"
      >
        <button
          type="button"
          class="btn icon rail-toggle"
          :aria-label="t('折叠侧边栏', 'Collapse sidebar')"
          :aria-expanded="!compact"
          @click="collapse"
        >
          <component :is="compact ? PanelLeftOpen : PanelLeftClose" />
        </button>
        <div v-for="group in groups" :key="group.title()" class="group grid gap-0.75">
          <h3>{{ group.title() }}</h3>
          <a
            v-for="link in group.items"
            :key="link.path"
            :href="link.path"
            :title="link.title()"
            :aria-current="link === admin ? 'page' : undefined"
          >
            <component :is="link.icon" />
            <span>{{ link.title() }}</span>
          </a>
        </div>
        <a class="back" href="/mirror" :title="t('返回投屏工作台', 'Back to casting')">
          <MonitorUp />
          <span>{{ t('返回投屏工作台', 'Back to casting') }}</span>
        </a>
        <small v-if="site.version">ScrcpyGate {{ site.version }}</small>
      </nav>
    </Teleport>
    <main><slot /></main>
  </div>
</template>
<style scoped>
.console {
  grid-template-columns: 208px minmax(0, 1fr);
  grid-template-rows: 48px minmax(0, 1fr);
  background: color-mix(in srgb, var(--bg) 50%, var(--segment));
}
header {
  grid-column: 1 / -1;
  gap: 12px;
  padding-inline: 18px;
  border-bottom: 1px solid var(--border);
  font-size: var(--ui-font);
}
.crumb, .identity, .navigation a {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: var(--ui-weight);
}
.crumb a, .crumb svg { color: var(--muted); font-weight: 400; }
.crumb svg { width: 14px; }
.actions { margin-left: auto; gap: 6px; }
.identity { line-height: 1.25; text-align: left; }
.identity small { display: block; font-weight: 400; color: var(--muted); }
.identity b {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--solid);
  color: #fff;
}
header :deep(.btn.icon), .rail-toggle { background: transparent; border: none; color: var(--text); }
header :deep(.btn.icon:hover), .rail-toggle:hover { background: var(--hover); }
.rail { border-right: 1px solid var(--border); }
.navigation { font-size: var(--ui-font); scrollbar-width: thin; }
.rail-toggle { margin-inline: 2px; }
.group, .navigation .back {
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.group h3, .navigation small {
  color: var(--muted);
  font-size: var(--ui-meta);
  padding: 3px 12px;
}
.navigation a {
  padding: 8px 12px;
  min-height: 40px;
  gap: 12px;
  border-radius: 9px;
  color: color-mix(in srgb, var(--text) 82%, var(--muted));
  text-decoration: none;
}
.navigation a:hover { background: var(--hover); }
.navigation a[aria-current] { color: var(--text); background: var(--soft); }
.navigation a[aria-current] svg { color: var(--blue); }
.navigation .back { margin-top: auto; border-radius: 0; }
.navigation small { margin-top: -9px; }
main { min-width: 0; overflow: auto; padding: 24px 28px; }
.menu,
.drawer:not([open]) {
  display: none;
}
.drawer {
  padding: 0;
  position: fixed;
  margin: 0;
  inset: 0 auto 0 0;
  width: min(286px, 87vw);
  height: 100dvh;
  max-height: 100dvh;
  border: none;
  background: var(--panel);
  color: var(--text);
}
.drawer::backdrop {
  background: #10192972;
}
.drawer-close {
  position: absolute;
  top: 18px;
  right: 12px;
}
@media (min-width: 901px) {
  .compact {
    grid-template-columns: 74px minmax(0, 1fr);
  }
  .compact .navigation a {
    padding-inline: 0;
    justify-content: center;
  }
  .compact .navigation span,
  .compact .navigation small,
  .compact h3 {
    display: none;
  }
}
@media (max-width: 900px) {
  .console {
    grid-template-columns: 100%;
  }
  .rail,
  .rail-toggle {
    display: none;
  }
  .menu {
    display: inline-flex;
  }
  .navigation { padding-top: 60px; }
  header {
    gap: 8px;
    min-height: 48px;
  }
  main {
    padding: 16px;
  }
}
@media (max-width: 600px) {
  .identity span,
  .crumb a:not(:last-child),
  .crumb svg {
    display: none;
  }
  .identity {
    padding-left: 0;
  }
  .actions {
    gap: 2px;
  }
  .crumb {
    font-size: var(--ui-font);
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
  header {
    padding: 0 12px;
  }
}
</style>

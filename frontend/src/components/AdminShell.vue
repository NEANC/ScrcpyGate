<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { ArrowLeft, Menu, PanelLeftClose, PanelLeftOpen, ChevronRight, X } from '@lucide/vue';
import { site, session, t, preference } from '../app';
import { admin, navigation } from '../navigation';
import Brand from './Brand.vue';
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
  { title: () => t('系统管理', 'System'), items: navigation.slice(5) },
];

// Desktop density is independent from the mobile menu state.
function collapse() {
  compact.value = !compact.value;
  preference('scrcpygate-admin-compact', compact.value ? '1' : '0');
}
</script>
<template>
  <div class="console grid min-h-dvh" :class="{ compact }">
    <aside class="rail sticky top-0 h-dvh bg-panel"></aside>
    <dialog ref="mobile" class="drawer" @click.self="mobile?.close()" :aria-label="t('菜单', 'Menu')">
      <button class="btn icon drawer-close" @click="mobile?.close()" :aria-label="t('关闭', 'Close')">
        <X />
      </button>
    </dialog>
    <Teleport defer :to="small ? '.drawer' : '.rail'">
      <nav
        class="navigation flex h-full flex-col gap-5.25 overflow-auto bg-panel px-3.5 py-5.5"
        aria-label="ScrcpyGate"
      >
        <Brand />
        <a class="back" href="/mirror" :title="t('返回投屏工作台', 'Back to casting')">
          <ArrowLeft />
          <span>{{ t('返回投屏工作台', 'Back to casting') }}</span>
        </a>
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
        <small>{{ site.version }}</small>
      </nav>
    </Teleport>
    <div class="stage">
      <header class="sticky top-0 z-10 flex items-center bg-panel">
        <button
          type="button"
          class="btn icon rail-toggle"
          :aria-label="t('折叠侧边栏', 'Collapse sidebar')"
          :aria-expanded="!compact"
          @click="collapse"
        >
          <component :is="compact ? PanelLeftOpen : PanelLeftClose" />
        </button>
        <button class="btn icon menu" :aria-label="t('菜单', 'Menu')" @click="mobile?.showModal()">
          <Menu />
        </button>
        <div class="crumb">
          <a href="/admin">{{ t('管理后台', 'Administration') }}</a>
          <ChevronRight />
          {{ admin?.title() }}
        </div>
        <div class="actions">
          <Preferences />
          <Notifications />
          <button
            class="identity"
            :title="session.username"
            :aria-label="t('账户设置', 'Account settings')"
            @click="$emit('account')"
          >
            <b>{{ session.username.slice(0, 1).toUpperCase() }}</b>
            <span class="max-w-[130px] truncate">{{ session.username }}</span>
          </button>
        </div>
      </header>
      <main><slot /></main>
    </div>
  </div>
</template>
<style scoped>
.console {
  grid-template-columns: 235px minmax(0, 1fr);
}
.rail {
  border-right: 1px solid var(--border);
}
.navigation .brand {
  padding: 0 10px;
  flex: none;
}
.navigation a {
  padding: 10px 12px;
  min-height: 41px;
  display: flex;
  align-items: center;
  gap: 13px;
  color: var(--muted);
  font-weight: 520;
  border-radius: 9px;
  text-decoration: none;
}
.navigation a:hover {
  background: var(--hover);
  color: var(--text);
}
.navigation a[aria-current] {
  background: var(--soft);
  color: var(--primary);
  font-weight: 650;
}
.navigation .back {
  background: var(--bg);
  border: 1px solid var(--border);
  font-size: 13px;
  color: var(--text);
}
.navigation small {
  margin-top: auto;
  padding: 5px 12px;
  color: var(--muted);
}
.group h3 {
  color: var(--muted);
  font-size: 11px;
  letter-spacing: 0.06em;
  padding: 0 12px 6px;
}
header {
  gap: 16px;
  padding: 0 clamp(16px, 2.6vw, 42px);
  min-height: 66px;
  border-bottom: 1px solid var(--border);
}
.crumb,
.identity {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: 550;
}
.crumb a,
.crumb svg {
  color: var(--muted);
  font-weight: 400;
}
.crumb svg {
  width: 14px;
}
.actions {
  margin-left: auto;
  gap: 6px;
}
.identity {
  border-left: 1px solid var(--border);
  padding-left: 16px;
  margin-left: 9px;
}
.identity b {
  color: var(--primary);
  background: var(--soft);
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border-radius: 50%;
}
header :deep(.btn.icon) {
  border: 0;
  background: transparent;
}
header :deep(.btn.icon:hover) {
  background: var(--hover);
}
main {
  padding: clamp(18px, 2.6vw, 42px);
}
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
    justify-content: center;
  }
  .compact .navigation .brand {
    padding: 0;
    justify-content: center;
  }
  .compact .navigation span,
  .compact .navigation small,
  .compact .navigation :deep(.brand span),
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
  .navigation .brand {
    padding-right: 34px;
  }
  header {
    gap: 8px;
    min-height: 58px;
  }
  main {
    padding: 16px;
  }
}
@media (max-width: 600px) {
  .identity span,
  .crumb a,
  .crumb svg {
    display: none;
  }
  .identity {
    padding-left: 0;
    border: 0;
  }
  .actions {
    gap: 2px;
  }
  .crumb {
    font-size: 13px;
  }
  header {
    padding: 0 12px;
  }
}
</style>

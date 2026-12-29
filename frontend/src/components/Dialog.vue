<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { X } from '@lucide/vue';
import { t } from '../app';

const props = defineProps<{ title: string; wide?: boolean; locked?: boolean; drawer?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const panel = ref<HTMLDialogElement>();
const heading = useId();

// Native modal focus is confined to the topmost dialog, including nested confirmations.
onMounted(() => panel.value?.showModal());
onBeforeUnmount(() => panel.value?.close());

// Keep enforced password changes visible even when Escape is pressed.
function dismiss() {
  if (!props.locked) emit('close');
}
</script>
<template>
  <dialog ref="panel" :aria-labelledby="heading" :class="{ wide, drawer }" @cancel.prevent="dismiss" @click.self="dismiss">
    <section>
      <header>
        <h2 :id="heading">{{ title }}</h2>
        <slot name="headerActions" />
        <button v-if="!locked" type="button" class="btn icon" :aria-label="t('关闭', 'Close')" @click="dismiss">
          <X />
        </button>
      </header>
      <div class="body"><slot /></div>
      <footer v-if="$slots.footer"><slot name="footer" /></footer>
    </section>
  </dialog>
</template>
<style scoped>
dialog {
  background: var(--panel);
  color: var(--text);
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 16px;
  font-size: var(--ui-font);
  width: min(500px, calc(100vw - 24px));
  max-width: none;
  max-height: none;
  box-shadow: 0 24px 64px -12px rgb(0 0 0 / 28%);
  margin: auto;
}
dialog.wide {
  width: min(880px, calc(100vw - 28px));
}
dialog::backdrop {
  background: rgb(0 0 0 / 38%);
  backdrop-filter: blur(3px);
}
section {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - 26px);
}
header,
footer {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 16px 22px;
  flex-wrap: wrap;
}
header {
  justify-content: space-between;
  border-bottom: 1px solid var(--border);
}
h2 {
  flex: 1;
  margin: 0;
  overflow-wrap: anywhere;
  font-size: var(--ui-section);
  font-weight: var(--ui-weight);
}
.btn.icon {
  width: 32px;
  min-height: 32px;
  border: 0;
  background: var(--hover);
}
.btn.icon svg {
  width: 14px;
  height: 14px;
}
footer {
  justify-content: flex-end;
  border-top: 1px solid var(--border);
}
.body {
  overflow: auto;
  overscroll-behavior: contain;
  padding: 22px;
}
dialog.drawer {
  inset: 0 0 0 auto;
  margin: 0;
  width: min(392px, calc(100vw - 24px));
  border-width: 0 0 0 1px;
  border-radius: 0;
}
.drawer section {
  height: 100dvh;
  max-height: none;
}
.drawer header {
  padding: 18px 20px 12px;
  border: 0;
}
.drawer .body {
  flex: 1 1 auto;
  min-height: 0;
  padding: 0 20px 20px;
  scrollbar-width: thin;
}
@media (prefers-reduced-motion: no-preference) {
  dialog.drawer[open] {
    animation: enter 220ms cubic-bezier(0.2, 0, 0, 1);
  }
  @keyframes enter {
    from {
      transform: var(--drawer-start, translateX(100%));
    }
  }
}
@media (max-width: 640px) {
  .body {
    padding: 16px;
  }
  header,
  footer {
    padding: 12px 16px;
  }
  dialog.drawer {
    --drawer-start: translateY(100%);
    inset: auto 0 0;
    width: 100%;
    border-width: 1px 0 0;
    border-radius: 20px 20px 0 0;
  }
  .drawer section {
    height: auto;
    max-height: 82dvh;
    padding-bottom: env(safe-area-inset-bottom);
  }
  .drawer section::before {
    content: '';
    flex: none;
    width: 36px;
    height: 5px;
    margin: 8px auto 0;
    border-radius: 99px;
    background: var(--border);
  }
  .drawer :deep(.btn:not(.icon)) {
    min-height: 44px;
  }
}
</style>

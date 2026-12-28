<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { X } from '@lucide/vue';
import { t } from '../app';

const props = defineProps<{ title: string; wide?: boolean; locked?: boolean }>();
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
  <dialog ref="panel" :aria-labelledby="heading" :class="{ wide }" @cancel.prevent="dismiss" @click.self="dismiss">
    <section>
      <header>
        <h2 :id="heading">{{ title }}</h2>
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
  width: min(500px, calc(100vw - 28px));
  max-width: none;
  max-height: none;
  box-shadow: 0 28px 100px #09162e36;
  margin: auto;
}
dialog.wide {
  width: min(880px, calc(100vw - 28px));
}
dialog::backdrop {
  background: rgb(9 19 40 / 40%);
  backdrop-filter: blur(3px);
}
section {
  display: flex;
  flex-direction: column;
  max-height: 90dvh;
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
footer {
  justify-content: flex-end;
  border-top: 1px solid var(--border);
}
.body {
  overflow: auto;
  overscroll-behavior: contain;
  padding: 22px;
}
@media (max-width: 600px) {
  .body {
    padding: 16px;
  }
  header,
  footer {
    padding: 12px 16px;
  }
}
</style>

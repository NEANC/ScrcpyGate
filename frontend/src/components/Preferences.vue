<script setup lang="ts">
import { Languages, Sun, Moon, Laptop } from '@lucide/vue';
import { t, locale, theme } from '../app';
</script>
<template>
  <div class="preferences">
    <label class="btn icon" :title="t('界面语言', 'Language')">
      <Languages />
      <select id="lang-select" v-model="locale" :aria-label="t('界面语言', 'Language')">
        <option value="zh-CN">简体中文</option>
        <option value="en-US">English</option>
      </select>
    </label>
    <label class="btn icon" :title="t('主题', 'Theme')">
      <component :is="theme === 'dark' ? Moon : theme === 'light' ? Sun : Laptop" />
      <select id="theme-select" v-model="theme" :aria-label="t('主题', 'Theme')">
        <option value="system">{{ t('跟随系统', 'System') }}</option>
        <option value="light">{{ t('浅色', 'Light') }}</option>
        <option value="dark">{{ t('深色', 'Dark') }}</option>
      </select>
    </label>
  </div>
</template>
<style scoped>
.preferences {
  display: flex;
  align-items: center;
  gap: 5px;
}
label {
  position: relative;
  overflow: hidden;
}
label:focus-within {
  outline: 2px solid var(--primary);
}
select {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: pointer;
}
</style>

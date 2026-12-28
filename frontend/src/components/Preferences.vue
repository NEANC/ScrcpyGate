<script setup lang="ts">
import { Languages, Sun, Moon, Laptop, Globe, ChevronDown } from '@lucide/vue';
import { t, locale, theme } from '../app';
defineProps<{ expanded?: boolean }>();
</script>
<template>
  <div class="preferences" :class="{ expanded }">
    <label class="btn" :class="expanded ? 'language' : 'icon'" :title="t('界面语言', 'Language')">
      <template v-if="expanded">
        <Globe /><span>{{ locale === 'en-US' ? 'English' : '简体中文' }}</span><ChevronDown class="arrow" />
      </template>
      <Languages v-else />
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
.expanded .btn {
  min-height: 34px;
  padding: 6px;
  background: var(--bg);
  color: var(--text);
}
.expanded .language {
  border-radius: 20px;
  padding-inline: 10px;
  font-weight: 450;
  white-space: nowrap;
}
.expanded svg.lucide { width: 16px; height: 16px; }
.expanded svg.arrow { width: 12px; }
@media (max-width: 1100px) {
  .language span, .language .arrow { display: none; }
  .expanded .language { width: 34px; padding-inline: 0; border-radius: 8px; }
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

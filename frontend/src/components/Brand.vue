<script setup lang="ts">
import { site } from '../app';
</script>
<template>
  <div class="brand">
    <svg viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <rect width="36" height="36" rx="10" fill="var(--primary)" />
      <path
        d="M13 10H9a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4m10-16h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4"
        stroke="white"
        stroke-width="2.2"
        stroke-linecap="round"
      />
      <path
        d="m13 20 5-5 5 5m-5-5v10"
        stroke="white"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
    <span>{{ site.title }}</span>
  </div>
</template>
<style scoped>
.brand {
  display: flex;
  align-items: center;
  gap: 11px;
  font-weight: 720;
  letter-spacing: -0.6px;
  font-size: 20px;
  min-width: 0;
}
svg {
  flex: none;
  width: 34px;
  height: 34px;
}
.brand span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>

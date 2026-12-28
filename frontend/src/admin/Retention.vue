<script setup lang="ts">
import { t } from '../app';
const days = defineModel<number>({ required: true });
</script>
<template>
  <select v-model="days">
    <option v-for="n in [0, 1, 3, 7, 15, 30]" :value="n" :key="n">
      {{ n ? n + t(' 天', ' day' + (n > 1 ? 's' : '')) : t('不清理', 'Keep indefinitely') }}
    </option>
  </select>
</template>

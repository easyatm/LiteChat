<script setup>
import { computed } from 'vue';
import { iconPaths } from '../lib/icons.js';

const props = defineProps({
  name: { type: String, required: true },
  size: { type: Number, default: 20 },
  extraClass: { type: String, default: '' },
});

const d = computed(() => iconPaths[props.name] || iconPaths.info);
</script>

<template>
  <svg
    class="icon"
    :class="[name === 'wave' ? 'voice' : '', extraClass]"
    :style="{ '--sz': `${size}px` }"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <path :d="d" :fill="name === 'stop' ? 'currentColor' : 'none'" />
  </svg>
</template>

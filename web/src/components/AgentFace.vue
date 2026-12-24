<script setup>
import { computed } from 'vue';
import Icon from './Icon.vue';
import { agentIcons } from '../lib/icons.js';

const props = defineProps({
  name: { type: String, default: 'bot' },
  color: { type: String, default: '' },
  size: { type: Number, default: 21 },
});

const cls = computed(() => props.color || agentIcons[props.name]?.[1] || '');
</script>

<template>
  <span class="bot-face" :class="cls">
    <Icon :name="name || 'bot'" :size="size" />
  </span>
</template>

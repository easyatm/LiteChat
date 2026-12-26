<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const props = defineProps({
  title: { type: String, default: '' },
  anchorRect: { type: Object, default: null },
  menuClass: { type: String, default: '' },
});

const emit = defineEmits(['close', 'scroll']);
const menuEl = ref(null);
const pos = ref({ left: 16, top: 64 });

const styleObj = computed(() => ({
  left: `${pos.value.left}px`,
  top: `${pos.value.top}px`,
}));

function updatePos() {
  if (!props.anchorRect || !menuEl.value) return;
  const rect = props.anchorRect;
  const el = menuEl.value;
  const w = el.offsetWidth || 285;
  const h = el.offsetHeight || 200;
  const left = Math.max(10, Math.min(window.innerWidth - w - 10, rect.x ?? rect.left ?? 10));
  const top = Math.max(
    8,
    rect.bottom + h + 10 < window.innerHeight ? rect.bottom + 5 : rect.top - h - 5,
  );
  pos.value = { left, top };
}

function onKey(e) {
  if (e.key === 'Escape') emit('close');
}

onMounted(() => {
  requestAnimationFrame(updatePos);
  window.addEventListener('keydown', onKey);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
});
</script>

<template>
  <Teleport to="body">
    <div class="pop-backdrop" @click="emit('close')">
      <div
        ref="menuEl"
        class="pop-menu"
        :class="menuClass"
        :style="styleObj"
        role="menu"
        :aria-label="title"
        @click.stop
        @scroll.passive="emit('scroll', $event)"
      >
        <div v-if="title" class="menuTitle">{{ title }}</div>
        <slot />
      </div>
      <slot name="overlay" />
    </div>
  </Teleport>
</template>

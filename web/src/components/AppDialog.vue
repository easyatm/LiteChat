<script setup>
import { nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import { dialogState, resolveDialog } from '../lib/dialog.js';

const btnRefs = ref([]);
const focusIndex = ref(0);
let prevActive = null;

function focusButton(idx) {
  const count = dialogState.current?.buttons?.length || 0;
  if (!count) return;
  const wrapped = ((idx % count) + count) % count;
  focusIndex.value = wrapped;
  nextTick(() => {
    btnRefs.value[wrapped]?.focus();
  });
}

function choose(value) {
  resolveDialog(value);
}

function handleKeydown(event) {
  const cur = dialogState.current;
  if (!cur) return;
  const count = cur.buttons.length;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    choose(cur.cancelValue);
    return;
  }
  if (event.key === 'ArrowRight' || (event.key === 'Tab' && !event.shiftKey)) {
    event.preventDefault();
    event.stopPropagation();
    focusButton(focusIndex.value + 1);
    return;
  }
  if (event.key === 'ArrowLeft' || (event.key === 'Tab' && event.shiftKey)) {
    event.preventDefault();
    event.stopPropagation();
    focusButton(focusIndex.value - 1);
    return;
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    event.stopPropagation();
    const targetBtn = cur.buttons[focusIndex.value];
    if (targetBtn && count > 0) choose(targetBtn.value);
  }
}

watch(
  () => dialogState.current,
  (cur, prev) => {
    if (cur && !prev) {
      prevActive = document.activeElement;
      window.addEventListener('keydown', handleKeydown, true);
    }
    if (cur) {
      btnRefs.value = [];
      focusIndex.value = cur.defaultIndex || 0;
      nextTick(() => focusButton(cur.defaultIndex || 0));
    } else if (prev) {
      window.removeEventListener('keydown', handleKeydown, true);
      const restore = prevActive;
      prevActive = null;
      nextTick(() => restore?.focus?.());
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown, true);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="dialogState.current"
      class="modal-overlay lc-dialog-overlay"
      @click.self="choose(dialogState.current.cancelValue)"
    >
      <div
        class="modal-card lc-dialog-card"
        role="alertdialog"
        aria-modal="true"
        :aria-label="dialogState.current.title"
      >
        <div class="dhead">
          <h2>{{ dialogState.current.title }}</h2>
          <button
            type="button"
            class="ico"
            aria-label="关闭"
            @click="choose(dialogState.current.cancelValue)"
          >
            <Icon name="close" :size="18" />
          </button>
        </div>
        <div class="body stack">
          <p class="lc-dialog-message">{{ dialogState.current.message }}</p>
        </div>
        <div class="dfoot lc-dialog-foot">
          <button
            v-for="(btn, idx) in dialogState.current.buttons"
            :key="btn.value"
            :ref="el => { if (el) btnRefs[idx] = el; }"
            type="button"
            class="btn lc-dialog-btn"
            :class="{ 'is-selected': focusIndex === idx }"
            @focus="focusIndex = idx"
            @click="choose(btn.value)"
          >
            {{ btn.label }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.lc-dialog-overlay {
  z-index: 80;
}
.lc-dialog-card {
  width: min(430px, 100%);
}
.lc-dialog-message {
  white-space: pre-line;
  color: var(--ink);
  font-size: 14px;
  line-height: 1.65;
}
.lc-dialog-foot {
  gap: 8px;
}
.lc-dialog-btn {
  min-width: 80px;
  min-height: 36px;
  padding: 0 14px;
  border: 1px solid var(--edge);
  background: var(--bg);
  color: var(--ink);
  font-weight: 500;
}
.lc-dialog-btn:hover:not(:disabled) {
  background: var(--hover);
}
.lc-dialog-btn.is-selected,
.lc-dialog-btn:focus-visible {
  background: var(--soft);
  border-color: var(--ink);
  outline: none;
}
</style>

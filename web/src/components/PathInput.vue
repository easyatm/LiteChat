<script setup>
import { nextTick, onMounted, ref } from 'vue';
import Icon from './Icon.vue';

const props = defineProps({
  initial: { type: String, default: '' },
  kind: { type: String, default: 'file' },
  submit: { type: Function, required: true },
  inline: { type: Boolean, default: false },
});
const emit = defineEmits(['cancel', 'done']);
const input = ref(null);
const name = ref(props.initial);
const error = ref('');
const busy = ref(false);
let finished = false;
let composing = false;

onMounted(async () => {
  await nextTick();
  if (!input.value) return;
  const start = name.value.lastIndexOf('/') + 1;
  const dot = name.value.lastIndexOf('.');
  input.value.focus();
  input.value.setSelectionRange(start, props.kind === 'file' && dot > start ? dot : name.value.length);
  input.value.scrollIntoView({ block: 'nearest' });
});

async function commit(event) {
  if (finished || busy.value || composing || event?.isComposing) return;
  const trimmed = name.value.trim();
  if (!trimmed || trimmed.endsWith('/')) {
    if (props.inline) {
      finished = true;
      emit('cancel');
      return;
    }
    error.value = '请输入名称';
    input.value?.focus();
    return;
  }
  if (props.inline && name.value === props.initial) {
    finished = true;
    emit('cancel');
    return;
  }
  busy.value = true;
  try {
    await props.submit(name.value);
    finished = true;
    emit('done');
  } catch (err) {
    error.value = err.message || '操作失败';
    nextTick(() => input.value?.focus());
  } finally {
    busy.value = false;
  }
}

function cancel() {
  if (finished || busy.value) return;
  finished = true;
  emit('cancel');
}

function handleBlur() {
  if (!props.inline || finished || busy.value || composing) return;
  commit();
}
</script>

<template>
  <div v-if="inline" class="path-inline" @keydown.esc.stop.prevent="cancel" @click.stop @dblclick.stop>
    <input
      ref="input"
      v-model="name"
      class="path-inline-input"
      :aria-label="kind === 'dir' ? '目录名称' : '文件名称'"
      :placeholder="kind === 'dir' ? '输入文件夹名' : '输入文件名'"
      :readonly="busy"
      autocomplete="off"
      spellcheck="false"
      @compositionstart="composing = true"
      @compositionend="composing = false"
      @input="error = ''"
      @keydown.enter.stop.prevent="commit"
      @blur="handleBlur"
    />
    <div v-if="error" class="path-inline-error" role="alert">{{ error }}</div>
  </div>
  <div v-else class="path-input" @keydown.esc.stop="cancel">
    <div class="row">
      <Icon :name="kind === 'dir' ? 'folderClosed' : 'file'" :size="16" />
      <input
        ref="input"
        v-model="name"
        class="input"
        :aria-label="kind === 'dir' ? '目录路径' : '文件路径'"
        :placeholder="kind === 'dir' ? '输入文件夹名' : '输入文件名'"
        :readonly="busy"
        autocomplete="off"
        spellcheck="false"
        @compositionstart="composing = true"
        @compositionend="composing = false"
        @input="error = ''"
        @keydown.enter.stop.prevent="commit"
      />
      <button type="button" class="ico" title="确认" aria-label="确认" :disabled="busy" @click="commit"><Icon name="check" :size="16" /></button>
      <button type="button" class="ico" title="取消" aria-label="取消" :disabled="busy" @click="cancel"><Icon name="close" :size="16" /></button>
    </div>
    <div v-if="error" class="error" role="alert">{{ error }}</div>
  </div>
</template>

<style scoped>
.path-inline {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
}
.path-inline-input {
  width: 100%;
  min-width: 0;
  height: 24px;
  line-height: 22px;
  font-size: 14px;
  margin: 1px 0 -1px -4px;
  padding: 0 4px;
  border: 1px solid var(--accent);
  border-radius: 3px;
  background: var(--bg);
  color: var(--ink);
  box-sizing: border-box;
}
.path-inline-error {
  position: absolute;
  left: -4px;
  top: calc(100% + 2px);
  z-index: 30;
  padding: 3px 7px;
  font-size: 12px;
  line-height: 1.4;
  color: #fff;
  background: #ba343e;
  border-radius: 4px;
  white-space: nowrap;
  box-shadow: var(--shadow);
}
.path-input { padding: 4px; min-width: 0; flex: 1 }
.row { gap: 2px; color: var(--accent) }
.input { min-width: 0; flex: 1; padding: 4px 6px; font-size: 13px; min-height: 32px; height: 32px }
.ico { flex: none; width: 26px; min-height: 32px; height: 32px }
@media (pointer: coarse) {
  .ico { width: 44px; height: 44px }
  .input { font-size: 16px; height: 40px }
}
</style>

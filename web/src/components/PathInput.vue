<script setup>
import { onMounted, ref } from 'vue';
import Icon from './Icon.vue';

const props = defineProps({ initial: String, kind: String, submit: Function });
const emit = defineEmits(['cancel', 'done']);
const input = ref(null);
const name = ref(props.initial);
const error = ref('');
const busy = ref(false);
onMounted(() => {
  const start = name.value.lastIndexOf('/') + 1;
  const dot = name.value.lastIndexOf('.');
  input.value.focus();
  input.value.setSelectionRange(start, props.kind === 'file' && dot > start ? dot : name.value.length);
  input.value.scrollIntoView({ block: 'nearest' });
});
async function commit(event) {
  if (busy.value || event.isComposing) return;
  if (!name.value.trim() || name.value.endsWith('/')) {
    error.value = '请输入名称';
    input.value.focus();
    return;
  }
  busy.value = true;
  try {
    await props.submit(name.value);
    emit('done');
  } catch (err) {
    error.value = err.message;
    input.value?.focus();
  } finally { busy.value = false; }
}
</script>
<template>
  <div class="path-input" @keydown.esc.stop="!busy && emit('cancel')">
    <div class="row">
      <Icon :name="kind==='dir'?'folder':'file'" :size="16" />
      <input ref="input" v-model="name" class="input" :aria-label="kind==='dir'?'目录路径':'文件路径'" :placeholder="kind==='dir'?'输入文件夹名':'输入文件名'" :readonly="busy" autocomplete="off" spellcheck="false" @input="error=''" @keydown.enter.stop.prevent="commit" />
      <button type="button" class="ico" title="确认" aria-label="确认" :disabled="busy" @click="commit"><Icon name="check" :size="16" /></button>
      <button type="button" class="ico" title="取消" aria-label="取消" :disabled="busy" @click="emit('cancel')"><Icon name="close" :size="16" /></button>
    </div>
    <div v-if="error" class="error" role="alert">{{ error }}</div>
  </div>
</template>
<style scoped>
.path-input { padding:4px;min-width:0;flex:1 }
.row { gap:2px;color:var(--accent) }
.input { min-width:0;flex:1;padding:4px 6px;font-size:13px;min-height:32px;height:32px }
.ico { flex:none;width:26px;min-height:32px;height:32px }
@media(pointer:coarse) { .ico { width:44px;height:44px } .input { font-size:16px;height:40px } }
</style>
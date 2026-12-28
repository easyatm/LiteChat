<script setup>
import { onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { state } from '../lib/store.js';
const props = defineProps({ modelValue: String, compare: String, language: String, readonly: Boolean, line: Number, previewable: Boolean });
const emit = defineEmits(['update:modelValue', 'position', 'save', 'selection', 'preview']);
const host = ref(null);
const fallback = ref(matchMedia('(pointer: coarse)').matches);
let api, editor, model, original, previewCtxKey, disposed = false;
const theme = () => {
  const mode = state.theme === 'light' || state.theme === 'dark'
    ? state.theme
    : document.documentElement.dataset.theme;
  return mode === 'light' ? 'litechat-light' : 'litechat-dark';
};
function jump() {
  if (!editor || !props.line) return;
  const target = original ? editor.getModifiedEditor() : editor;
  target.setPosition({ lineNumber: props.line, column: 1 });
  target.revealLineInCenter(props.line);
}
onMounted(async () => {
  if (fallback.value) return;
  try {
    api = (await import('../lib/monaco.js')).default;
    if (disposed) return;
    const options = { automaticLayout: true, minimap: { enabled: false }, theme: theme(), readOnly: props.readonly, contextmenu: true,
      scrollBeyondLastLine: false, fontSize: 14, lineHeight: 22, tabSize: 2, wordWrap: 'on', links: false, padding: { top: 10 },
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8, useShadows: false, verticalSliderSize: 6, horizontalSliderSize: 6 } };
    model = api.editor.createModel(props.modelValue, props.language);
    if (props.compare !== undefined) {
      original = api.editor.createModel(props.compare, props.language);
      editor = api.editor.createDiffEditor(host.value, { ...options, readOnly: true, renderSideBySide: host.value.clientWidth > 700 });
      editor.setModel({ original, modified: model });
    } else {
      editor = api.editor.create(host.value, { ...options, model });
      editor.addCommand(api.KeyMod.CtrlCmd | api.KeyCode.KeyS, () => emit('save'));
      previewCtxKey = editor.createContextKey('canPreviewFile', Boolean(props.previewable));
      editor.addAction({
        id: 'litechat.previewFile',
        label: '预览',
        precondition: 'canPreviewFile',
        contextMenuGroupId: 'navigation',
        contextMenuOrder: 0.5,
        run: () => emit('preview'),
      });
      editor.onDidChangeCursorPosition(event => emit('position', event.position));
      editor.onDidChangeCursorSelection(event => emit('selection', model.getValueInRange(event.selection)));
      model.onDidChangeContent(() => emit('update:modelValue', model.getValue()));
    }
    jump();
  } catch { fallback.value = true; }
});
watch(() => props.modelValue, value => { if (model && model.getValue() !== value) model.setValue(value); });
watch(() => props.compare, value => { if (original && original.getValue() !== value) original.setValue(value); });
watch(() => props.language, language => { if (model) api.editor.setModelLanguage(model, language); });
watch(() => props.line, jump);
watch(() => props.readonly, value => { if (!original) editor?.updateOptions({ readOnly:value }); });
watch(() => props.previewable, value => { previewCtxKey?.set(Boolean(value)); });
watch(() => state.theme, () => api?.editor.setTheme(theme()));
onBeforeUnmount(() => { disposed = true; editor?.dispose(); model?.dispose(); original?.dispose(); });
</script>
<template>
  <div class="code-frame">
    <template v-if="fallback">
      <textarea v-if="compare !== undefined" readonly :value="compare" aria-label="原始内容"></textarea>
      <textarea :readonly="readonly || compare !== undefined" :value="modelValue" aria-label="文件内容" spellcheck="false" @input="emit('update:modelValue',$event.target.value)" @select="emit('selection',$event.target.value.slice($event.target.selectionStart,$event.target.selectionEnd))"></textarea>
    </template>
    <div v-else ref="host" class="monaco-host"></div>
  </div>
</template>
<style scoped>
.code-frame,.monaco-host { width:100%;height:100%;min-height:0;overflow:hidden;display:flex;flex-direction:column }
textarea { resize:none;flex:1;min-height:0;padding:14px;background:var(--bg);color:var(--ink);border:1px solid var(--line);font:14px/1.6 Consolas,monospace }
</style>
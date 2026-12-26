<script setup>
import { ref } from 'vue';
import Icon from './Icon.vue';
import PathInput from './PathInput.vue';
import { apiRequest } from '../lib/api.js';
import { showToast } from '../lib/store.js';
const props = defineProps({ agent: String });
const url = `/api/settings/agents/${props.agent}/template`;
const data = ref(null);
const chosen = ref(null);
const upload = ref(null);
const editing = ref(null);
async function load() {
  if (!data.value) try { data.value = await apiRequest(url); } catch (error) { showToast(error.message); }
}
function add(kind, name = '', fields = {}) {
  const prefix = chosen.value?.kind === 'dir' ? chosen.value.path + '/' : '';
  editing.value = { kind, initial: prefix + name, fields };
}
function submitPath(path) {
  if (data.value.entries.some(item => item.path === path)) throw new Error('目标已存在');
  const { kind, fields } = editing.value;
  data.value.entries.push({ kind, path, content: '', ...fields });
  chosen.value = data.value.entries.at(-1);
}
async function receive(event) {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = '';
  if (file.size > 10485760) return showToast('文件过大');
  const reader = new FileReader();
  reader.onload = () => add('file', file.name, { base64: reader.result.split(',')[1], preview: /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? reader.result : '' });
  if (/\.(png|jpe?g|gif|webp)$/i.test(file.name)) reader.readAsDataURL(file);
  else add('file', file.name, { content: await file.text() });
}
async function save() {
  try {
    const entries = data.value.entries.map(({ preview, ...entry }) => entry);
    data.value = await apiRequest(url, { method: 'PUT', body: { version: data.value.version, entries } });
    chosen.value = null;
    showToast('模板已保存');
  } catch (error) { showToast(error.message); }
}
</script>
<template>
  <details @toggle="load">
    <summary>资料空间模板</summary>
    <div v-if="data" class="stack">
      <div class="row wrap">
        <button class="btn" @click="add('dir')">新目录</button><button class="btn" @click="add('file')">新文件</button>
        <button class="btn" @click="upload.click()">上传</button><input ref="upload" hidden type="file" @change="receive" />
        <button class="primary" @click="save">保存模板</button>
      </div>
      <PathInput v-if="editing" :key="editing.kind+editing.initial" :initial="editing.initial" :kind="editing.kind" :submit="submitPath" @done="editing=null" @cancel="editing=null" />
      <div v-for="entry in data.entries" :key="entry.path" class="between">
        <button class="row ell" @click="chosen=entry"><Icon :name="entry.kind==='dir'?'folder':'file'" />{{ entry.path }}</button>
        <button class="ico" title="移除" @click="data.entries=data.entries.filter(item=>item!==entry && !item.path.startsWith(entry.path+'/')); chosen=null"><Icon name="trash" /></button>
      </div>
      <template v-if="chosen?.kind==='file'">
        <img v-if="chosen.base64" :src="chosen.preview || 'data:image/png;base64,'+chosen.base64" style="max-height:150px;object-fit:contain" />
        <textarea v-else v-model="chosen.content" class="input" rows="7" :aria-label="chosen.path"></textarea>
      </template>
    </div>
  </details>
</template>
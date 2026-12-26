<script setup>
import { ref, watch } from 'vue';
import { apiRequest } from '../lib/api.js';
import { showConfirm } from '../lib/dialog.js';
import { state, switchProject, showToast } from '../lib/store.js';
import Icon from './Icon.vue';
const project = state.projectDialog;
const name = ref(project.name || '');
const permission = ref(project.permission || 'write');
const agent = ref('');
const templateData = ref(null);
const conflicts = ref([]);
const rename = ref(false);
const busy = ref(false);
const error = ref('');
const url = '/api/projects' + (project.id ? `/${project.id}` : '');
watch(agent, async id => {
  templateData.value = null;
  conflicts.value = [];
  if (!id) return;
  try {
    const data = await apiRequest(`/api/settings/agents/${id}/template`);
    if (project.id) {
      const paths = new Set();
      let cursor = 0;
      do {
        const result = await apiRequest(`/api/workspaces/${project.id}/nodes?cursor=${cursor}`);
        for (const item of result.nodes) if (!item.deleted) paths.add(item.path);
        cursor = result.cursor;
      } while (cursor && agent.value === id);
      if (agent.value === id) conflicts.value = data.entries.filter(item => paths.has(item.path)).map(item => item.path);
    }
    if (agent.value === id) templateData.value = data;
  } catch (err) { error.value = err.message; }
});
async function save() {
  busy.value = true;
  try {
    const body = { name: name.value, permission: permission.value, agent: agent.value, version: templateData.value?.version, rename: rename.value };
    const result = await apiRequest(url, { method: project.id ? 'PATCH' : 'POST', body });
    state.projects = [result, ...state.projects.filter(item => item.id !== result.id)];
    if (state.project?.id === result.id) state.project = result;
    if (project.id && agent.value) {
      const response = await apiRequest(`/api/workspaces/${project.id}/import-template`, { method: 'POST', body });
      showToast(`模板导入完成，跳过 ${response.skipped.length} 项`);
    }
    if (!project.id) await switchProject(result);
    state.projectDialog = null;
  } catch (err) { error.value = err.message; } finally { busy.value = false; }
}
async function remove() {
  try {
    if (state.dirtyPaths.length) throw new Error('请先处理未保存文件');
    const info = await apiRequest(url);
    const ok = await showConfirm(
      `永久删除「${info.name}」及 ${info.chats} 个聊天、${info.files} 个文件（含回收站）和全部版本？`,
      { title: '删除项目', confirmText: '删除', cancelText: '取消', defaultIndex: 1, danger: true },
    );
    if (!ok) return;
    await apiRequest(url, { method: 'DELETE' });
    state.projects = state.projects.filter(item => item.id !== project.id);
    if (state.project?.id === project.id) await switchProject(null);
    state.projectDialog = null;
  } catch (err) { error.value = err.message; }
}
</script>
<template>
  <div class="modal-overlay" @click.self="state.projectDialog=null">
    <form class="modal-card" role="dialog" @submit.prevent="save">
      <div class="dhead"><h2>{{ project.id ? '项目设置' : '新建项目' }}</h2><button type="button" class="ico" aria-label="关闭" @click="state.projectDialog=null"><Icon name="close" /></button></div>
      <div class="body stack">
        <label class="field">项目名称<input v-model.trim="name" autofocus required maxlength="80" class="input" /></label>
        <label class="field">助手权限上限<select v-model="permission" class="input"><option value="off">关闭</option><option value="read">只读</option><option value="write">读写</option></select></label>
        <label class="field">导入助手模板<select v-model="agent" class="input"><option value="">{{ project.id?'不导入':'空白项目' }}</option><option v-for="item in state.agents" :key="item.id" :value="item.id">{{ item.name }}</option></select></label>
        <div v-if="templateData" class="info"><div v-for="entry in templateData.entries" :key="entry.path">{{ entry.path }} <b v-if="conflicts.includes(entry.path)">已存在</b></div><span v-if="!templateData.entries.length">模板为空</span></div>
        <label v-if="project.id && agent"><input v-model="rename" type="checkbox" /> 同名文件自动改名（默认跳过）</label>
        <div v-if="error" class="error">{{ error }}</div>
      </div>
      <div class="dfoot"><button v-if="project.id" type="button" class="btn" style="color:var(--red);margin-right:auto" @click="remove">删除项目</button><button class="primary" :disabled="busy || (!!agent && !templateData)">{{ project.id?'保存':'创建项目' }}</button></div>
    </form>
  </div>
</template>
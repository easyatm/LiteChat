<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { apiRequest } from '../lib/api.js';
import { showConfirm } from '../lib/dialog.js';
import { copyToClipboard } from '../lib/format.js';
import { showToast, state, switchProject } from '../lib/store.js';
import Icon from './Icon.vue';

const props = defineProps({
  project: { type: Object, required: true },
});
const emit = defineEmits(['updated', 'mcp-changed']);

const name = ref(props.project.name || '');
const permission = ref(props.project.permission || 'write');
const description = ref(props.project.description || '');
const agent = ref('');
const templateData = ref(null);
const conflicts = ref([]);
const rename = ref(false);
const savingBase = ref(false);
const baseError = ref('');

// 独立 MCP Server 配置状态
const mcpLoading = ref(false);
const mcpSaving = ref(false);
const mcpError = ref('');
const mcp = ref(null);
const mcpEnabled = ref(false);
const mcpKeyInput = ref('');
const mcpKeyTouched = ref(false);
const showKey = ref(false);

const url = computed(() => `/api/projects/${props.project.id}`);

// 始终优先按当前浏览器访问的 Host 与项目 UUID 生成完整 MCP URL
const currentOriginUrl = computed(() => {
  const id = props.project?.id;
  if (!id) return '';
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/mcp/${id}`;
  }
  return mcp.value?.url || `/mcp/${id}`;
});

watch(
  () => props.project,
  (next) => {
    if (!next) return;
    name.value = next.name || '';
    permission.value = next.permission || 'write';
    description.value = next.description || '';
  },
);

watch(agent, async (id) => {
  templateData.value = null;
  conflicts.value = [];
  if (!id) return;
  try {
    const data = await apiRequest(`/api/settings/agents/${id}/template`);
    const paths = new Set();
    let cursor = 0;
    do {
      const result = await apiRequest(`/api/workspaces/${props.project.id}/nodes?cursor=${cursor}`);
      for (const item of result.nodes) if (!item.deleted) paths.add(item.path);
      cursor = result.cursor;
    } while (cursor && agent.value === id);
    if (agent.value === id) {
      conflicts.value = data.entries.filter((item) => paths.has(item.path)).map((item) => item.path);
      templateData.value = data;
    }
  } catch (err) {
    baseError.value = err.message;
  }
});

async function loadMcp() {
  mcpLoading.value = true;
  mcpError.value = '';
  try {
    const data = await apiRequest(`${url.value}/mcp`);
    mcp.value = data;
    mcpEnabled.value = Boolean(data.enabled);
    mcpKeyInput.value = data.key || '';
    mcpKeyTouched.value = false;
    emit('mcp-changed', data);
  } catch (err) {
    mcpError.value = err.message || '加载 MCP 配置失败';
  } finally {
    mcpLoading.value = false;
  }
}

async function saveBase() {
  savingBase.value = true;
  baseError.value = '';
  try {
    const body = {
      name: name.value,
      permission: permission.value,
      description: description.value,
      agent: agent.value,
      version: templateData.value?.version,
      rename: rename.value,
    };
    const result = await apiRequest(url.value, { method: 'PATCH', body });
    state.projects = [result, ...state.projects.filter((item) => item.id !== result.id)];
    if (state.project?.id === result.id) state.project = result;
    if (agent.value) {
      const response = await apiRequest(`/api/workspaces/${props.project.id}/import-template`, { method: 'POST', body });
      showToast(`已保存，模板导入完成（跳过 ${response.skipped.length} 项）`);
      agent.value = '';
      templateData.value = null;
      conflicts.value = [];
    } else {
      showToast('项目设置已保存');
    }
    emit('updated', result);
    await loadMcp();
  } catch (err) {
    baseError.value = err.message || '保存失败';
  } finally {
    savingBase.value = false;
  }
}

async function saveMcp(extra = {}) {
  mcpSaving.value = true;
  mcpError.value = '';
  try {
    const body = {
      enabled: mcpEnabled.value,
      ...extra,
    };
    if (mcpKeyTouched.value && !('accessKey' in extra)) {
      body.accessKey = mcpKeyInput.value.trim();
    }
    const data = await apiRequest(`${url.value}/mcp`, { method: 'PUT', body });
    mcp.value = data;
    mcpEnabled.value = Boolean(data.enabled);
    mcpKeyInput.value = data.key || '';
    mcpKeyTouched.value = false;
    emit('mcp-changed', data);
    showToast('MCP 设置已保存');
  } catch (err) {
    mcpError.value = err.message || '保存 MCP 设置失败';
  } finally {
    mcpSaving.value = false;
  }
}

function toggleMcpEnabled() {
  mcpEnabled.value = !mcpEnabled.value;
  saveMcp({ enabled: mcpEnabled.value });
}

function generateRandomKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  mcpKeyInput.value = `lcm_${token}`;
  mcpKeyTouched.value = true;
  showKey.value = true;
}

function clearKey() {
  mcpKeyInput.value = '';
  mcpKeyTouched.value = true;
}

async function copyText(text, label = '已复制') {
  const ok = await copyToClipboard(text);
  showToast(ok ? label : '复制失败');
}

async function removeProject() {
  try {
    if (state.dirtyPaths.length) throw new Error('请先保存或关闭未保存文件');
    const info = await apiRequest(url.value);
    const ok = await showConfirm(
      `永久删除「${info.name}」及 ${info.chats} 个聊天、${info.files} 个文件（含回收站）和全部版本？`,
      { title: '删除项目', confirmText: '删除', cancelText: '取消', defaultIndex: 1, danger: true },
    );
    if (!ok) return;
    await apiRequest(url.value, { method: 'DELETE' });
    state.projects = state.projects.filter((item) => item.id !== props.project.id);
    if (state.project?.id === props.project.id) await switchProject(null);
  } catch (err) {
    baseError.value = err.message || '删除项目失败';
  }
}

onMounted(loadMcp);
</script>

<template>
  <div class="proj-tab-scroll selectable">
    <div class="proj-tab-inner">
      <header class="proj-tab-head">
        <div class="proj-tab-title">
          <Icon name="settings" :size="20" />
          <h2>项目设置</h2>
        </div>
        <span class="muted proj-tab-id">ID：{{ project.id }}</span>
      </header>

      <!-- 基础设置 -->
      <form class="proj-card" @submit.prevent="saveBase">
        <div class="proj-card-head">
          <h3>基础设置</h3>
        </div>
        <div class="proj-grid">
          <label class="field">
            项目名称
            <input v-model.trim="name" required maxlength="80" class="input" />
          </label>
          <label class="field">
            助手权限上限
            <select v-model="permission" class="input">
              <option value="off">关闭（禁止工具读写）</option>
              <option value="read">只读（仅浏览、搜索与读取）</option>
              <option value="write">读写（全部内置文件工具）</option>
            </select>
          </label>
          <label class="field proj-span-2">
            项目介绍
            <textarea
              v-model="description"
              rows="4"
              maxlength="20000"
              class="input"
              placeholder="介绍项目目标、目录结构、约定与注意事项，AI 可通过 workspace_info 工具获取此说明"
            ></textarea>
          </label>
          <label class="field proj-span-2">
            导入助手模板
            <select v-model="agent" class="input">
              <option value="">不导入</option>
              <option v-for="item in state.agents" :key="item.id" :value="item.id">{{ item.name }}</option>
            </select>
          </label>
        </div>
        <div v-if="templateData" class="info proj-template-box">
          <div v-for="entry in templateData.entries" :key="entry.path">
            {{ entry.path }} <b v-if="conflicts.includes(entry.path)">已存在</b>
          </div>
          <span v-if="!templateData.entries.length">模板为空</span>
        </div>
        <label v-if="agent" class="proj-check">
          <input v-model="rename" type="checkbox" />
          <span>同名文件自动改名（默认跳过）</span>
        </label>
        <div v-if="baseError" class="error">{{ baseError }}</div>
        <div class="proj-card-foot">
          <button type="submit" class="primary" :disabled="savingBase || (!!agent && !templateData)">
            {{ savingBase ? '保存中…' : '保存基础设置' }}
          </button>
        </div>
      </form>

      <!-- 项目独立 MCP Server -->
      <section class="proj-card">
        <div class="proj-card-head">
          <div>
            <h3>MCP Server</h3>
            <p class="muted proj-sub">
              为当前项目提供独立的免登录 MCP 端点（Streamable HTTP），外部远程 AI 可直接调用本项目内置的文件工具。
            </p>
          </div>
          <div class="proj-switch-wrap">
            <span class="chip" :class="{ 'is-ok': mcpEnabled }">{{ mcpEnabled ? '已启用' : '未启用' }}</span>
            <button
              type="button"
              class="proj-switch"
              role="switch"
              :aria-checked="mcpEnabled"
              :disabled="mcpLoading || mcpSaving"
              :title="mcpEnabled ? '停用 MCP Server' : '启用 MCP Server'"
              @click="toggleMcpEnabled"
            >
              <span></span>
            </button>
          </div>
        </div>

        <div v-if="mcpLoading && !mcp" class="muted">正在加载 MCP 配置…</div>
        <template v-else-if="mcp">
          <div class="field">
            <div class="proj-label-row">
              <span>MCP 地址</span>
              <span class="muted">{{ mcp.hasKey ? '已启用密钥验证' : '免密钥直连' }}</span>
            </div>
            <div class="proj-input-row">
              <input class="input proj-mono grow" type="text" readonly :value="currentOriginUrl" />
              <button type="button" class="btn" @click="copyText(currentOriginUrl, '已复制 MCP URL')">
                <Icon name="copy" :size="15" />复制
              </button>
            </div>
          </div>

          <div class="field">
            <div class="proj-label-row">
              <span>访问密钥（可选）</span>
              <span class="muted">留空保存则允许凭 URL 直接访问；设置后需携带 Authorization: Bearer</span>
            </div>
            <div class="proj-input-row">
              <div class="proj-secret-wrap grow">
                <input
                  v-model="mcpKeyInput"
                  class="input proj-mono"
                  :class="{ 'is-masked': !showKey && mcpKeyInput }"
                  type="text"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="可选，留空表示不需要密钥"
                  @input="mcpKeyTouched = true"
                />
                <button
                  type="button"
                  class="ico proj-eye-btn"
                  :title="showKey ? '隐藏密钥' : '显示密钥'"
                  :aria-label="showKey ? '隐藏密钥' : '显示密钥'"
                  @click="showKey = !showKey"
                >
                  <Icon :name="showKey ? 'eyeOff' : 'eye'" :size="15" />
                </button>
              </div>
              <button type="button" class="btn" @click="generateRandomKey">
                <Icon name="key" :size="15" />随机生成
              </button>
              <button type="button" class="btn" :disabled="!mcpKeyInput" @click="clearKey">清空</button>
              <button type="button" class="btn" :disabled="!mcpKeyInput" @click="copyText(mcpKeyInput, '已复制访问密钥')">
                <Icon name="copy" :size="15" />复制
              </button>
            </div>
          </div>

          <div class="proj-card-foot">
            <button type="button" class="primary" :disabled="mcpSaving" @click="saveMcp()">
              {{ mcpSaving ? '保存中…' : '保存 MCP 设置' }}
            </button>
          </div>
        </template>
        <div v-if="mcpError" class="error">{{ mcpError }}</div>
      </section>

      <!-- 危险操作 -->
      <section class="proj-card proj-danger-card">
        <div class="proj-card-head">
          <div>
            <h3>删除项目</h3>
            <p class="muted proj-sub">将永久删除该项目下的全部聊天记录、工作区文件（含回收站）与历史版本。</p>
          </div>
          <button type="button" class="btn proj-danger-btn" @click="removeProject">
            <Icon name="trash" :size="15" />删除项目
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

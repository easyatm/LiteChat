<script setup>
import TemplateEditor from './TemplateEditor.vue';
import CodeEditor from './CodeEditor.vue';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import AgentFace from './AgentFace.vue';
import Icon from './Icon.vue';
import { apiRequest } from '../lib/api.js';
import {
  copyToClipboard,
  formatFileSize,
  formatTime,
  policyLabels,
  previewMcpEndpoint,
  previewUpstreamUrl,
  reasoningEffortOptions,
  serviceKindLabels,
} from '../lib/format.js';
import { agentIcons } from '../lib/icons.js';
import {
  allModels,
  disconnectSocket,
  openConfirm,
  refreshSettings,
  showToast,
  state,
} from '../lib/store.js';

const emit = defineEmits(['close']);
const navOpen = ref(false);

function selectTab(key) {
  state.settingsTab = key;
  navOpen.value = false;
}

const navItems = [
  { key: 'models', label: '上游与模型', icon: 'server' },
  { key: 'agents', label: '助手', icon: 'bot' },
  { key: 'siri', label: 'Siri / 快捷指令', icon: 'wave' },
  { key: 'mcp', label: 'MCP', icon: 'tools' },
  { key: 'security', label: '访问安全', icon: 'lock' },
  { key: 'upstreamLogs', label: '访问明细', icon: 'list' },
];

const currentTitle = computed(() => navItems.find((n) => n.key === state.settingsTab)?.label || '设置');
const siriAgent = computed(() => state.agents.find((a) => a.id === state.bindings.siriAgentId) || null);
const auxModelValue = computed(() =>
  state.bindings.auxProviderId && state.bindings.auxModelId
    ? `${state.bindings.auxProviderId}::${state.bindings.auxModelId}`
    : '',
);

// 审计日志
const auditLogs = ref([]);
async function loadAudit() {
  try {
    const res = await apiRequest('/api/auth/audit');
    auditLogs.value = res.logs || [];
    state.tokenConfigured = Boolean(res.tokenConfigured);
    state.tokenCreatedAt = res.tokenCreatedAt || null;
    state.passwordInitialized = Boolean(res.passwordInitialized);
  } catch {
    // 忽略
  }
}

watch(
  () => state.settingsTab,
  (tab) => {
    if (tab === 'security') {
      loadAudit();
      loadScriptToken();
      loadAccessPassword();
    } else if (tab === 'upstreamLogs') {
      loadUpstreamLogs(false);
    }
  },
  { immediate: true },
);

// ============ 上游编辑器 ============
const providerEditor = ref(null);
const importModal = ref(null); // { url, list, selected }
let providerEditorSeq = 0;

async function openProviderEditor(provider = null) {
  const seq = ++providerEditorSeq;
  providerEditor.value = {
    id: provider?.id || '',
    name: provider?.name || '',
    baseUrl: provider?.baseUrl || '',
    apiKey: '',
    hasKey: Boolean(provider?.hasKey),
    secretLoaded: !provider?.hasKey,
    showSecret: false,
    loadingSecret: false,
    models: provider
      ? provider.models.map((m) => ({
          id: m.id,
          modelId: m.modelId,
          displayName: m.displayName,
          supportsVision: Boolean(m.supportsVision),
          supportsTools: Boolean(m.supportsTools),
          supportsReasoning: m.supportsReasoning !== false,
        }))
      : [],
    error: '',
    fetching: false,
    saving: false,
  };
  if (provider?.id && provider?.hasKey) {
    providerEditor.value.loadingSecret = true;
    try {
      const res = await apiRequest(`/api/settings/providers/${provider.id}/secret`);
      if (seq === providerEditorSeq && providerEditor.value) {
        providerEditor.value.apiKey = res.apiKey || '';
        providerEditor.value.secretLoaded = true;
      }
    } catch (err) {
      if (seq === providerEditorSeq && providerEditor.value) {
        showToast(err.message || '读取已保存密钥失败');
      }
    } finally {
      if (seq === providerEditorSeq && providerEditor.value) {
        providerEditor.value.loadingSecret = false;
      }
    }
  }
}

async function toggleProviderSecret() {
  const ed = providerEditor.value;
  if (!ed) return;
  if (ed.showSecret) {
    ed.showSecret = false;
    return;
  }
  if (ed.id && ed.hasKey && !ed.secretLoaded) {
    ed.loadingSecret = true;
    try {
      const res = await apiRequest(`/api/settings/providers/${ed.id}/secret`);
      ed.apiKey = res.apiKey || '';
      ed.secretLoaded = true;
    } catch (err) {
      showToast(err.message || '读取密钥失败');
      return;
    } finally {
      ed.loadingSecret = false;
    }
  }
  ed.showSecret = true;
}

const editorPreviewUrl = computed(() => previewUpstreamUrl(providerEditor.value?.baseUrl || ''));

function addManualModel() {
  providerEditor.value.models.push({
    id: '',
    modelId: '',
    displayName: '',
    supportsVision: false,
    supportsTools: false,
    supportsReasoning: true,
  });
}

async function fetchModelsFromUpstream() {
  const ed = providerEditor.value;
  const cleanUrl = previewUpstreamUrl(ed.baseUrl);
  if (!cleanUrl) {
    ed.error = '请先填写有效的 HTTP(S) 上游基础地址';
    return;
  }
  ed.error = '';
  ed.fetching = true;
  try {
    const res = await apiRequest('/api/settings/providers/fetch-models', {
      method: 'POST',
      body: {
        providerId: ed.id || '',
        baseUrl: cleanUrl,
        apiKey: ed.apiKey || '',
      },
    });
    const existingIds = new Set(ed.models.map((m) => m.modelId));
    const candidates = (res.models || []).filter((id) => !existingIds.has(id));
    if (!candidates.length) {
      showToast('没有可导入的新模型，现有配置已保留');
      return;
    }
    importModal.value = {
      url: res.modelsUrl,
      list: candidates,
      selected: [],
      filter: '',
    };
  } catch (err) {
    showToast(err.message || '拉取模型失败，现有配置已保留');
  } finally {
    ed.fetching = false;
  }
}

function getFilteredImportModels() {
  const imp = importModal.value;
  if (!imp) return [];
  const q = String(imp.filter || '').trim().toLowerCase();
  if (!q) return imp.list;
  return imp.list.filter((id) => String(id).toLowerCase().includes(q));
}

function isImportAllSelected() {
  const visible = getFilteredImportModels();
  if (!visible.length || !importModal.value) return false;
  const set = new Set(importModal.value.selected);
  return visible.every((id) => set.has(id));
}

function isImportSomeSelected() {
  const visible = getFilteredImportModels();
  if (!visible.length || !importModal.value) return false;
  const set = new Set(importModal.value.selected);
  const cnt = visible.filter((id) => set.has(id)).length;
  return cnt > 0 && cnt < visible.length;
}

function toggleAllImportModels() {
  const visible = getFilteredImportModels();
  const imp = importModal.value;
  if (!visible.length || !imp) return;
  const set = new Set(imp.selected);
  const allChecked = visible.every((id) => set.has(id));
  if (allChecked) {
    for (const id of visible) set.delete(id);
  } else {
    for (const id of visible) set.add(id);
  }
  imp.selected = [...set];
}

function confirmImportModels() {
  const imp = importModal.value;
  if (!imp || !imp.selected.length) {
    showToast('请至少选择一个模型');
    return;
  }
  for (const modelId of imp.selected) {
    providerEditor.value.models.push({
      id: '',
      modelId,
      displayName: modelId,
      supportsVision: false,
      supportsTools: false,
      supportsReasoning: true,
    });
  }
  importModal.value = null;
}

async function saveProvider() {
  const ed = providerEditor.value;
  if (!ed.name.trim()) {
    ed.error = '请输入上游名称';
    return;
  }
  if (!previewUpstreamUrl(ed.baseUrl)) {
    ed.error = '请输入有效的 HTTP(S) 基础地址，不含账号密码、查询串或片段';
    return;
  }
  const seen = new Set();
  for (const m of ed.models) {
    const mid = m.modelId.trim();
    if (!mid) {
      ed.error = '请填写所有模型 ID';
      return;
    }
    if (seen.has(mid)) {
      ed.error = `同一上游内模型 ID 重复：${mid}`;
      return;
    }
    seen.add(mid);
  }
  ed.error = '';
  ed.saving = true;
  try {
    const payload = {
      name: ed.name.trim(),
      baseUrl: ed.baseUrl.trim(),
      apiKey: ed.apiKey,
      replaceApiKey: ed.secretLoaded,
      models: ed.models.map((m) => ({
        id: m.id,
        modelId: m.modelId.trim(),
        displayName: (m.displayName || m.modelId).trim(),
        supportsVision: m.supportsVision,
        supportsTools: m.supportsTools,
        supportsReasoning: m.supportsReasoning !== false,
      })),
    };
    if (ed.id) {
      await apiRequest(`/api/settings/providers/${ed.id}`, { method: 'PUT', body: payload });
    } else {
      await apiRequest('/api/settings/providers', { method: 'POST', body: payload });
    }
    providerEditor.value = null;
    await refreshSettings();
    showToast('上游与模型已保存');
  } catch (err) {
    ed.error = err.message || '保存上游失败';
  } finally {
    ed.saving = false;
  }
}

function handleDeleteProvider(p) {
  openConfirm({
    title: '删除上游',
    message: `确认删除「${p.name}」及其模型配置？`,
    confirmText: '删除',
    danger: true,
    onConfirm: async () => {
      try {
        await apiRequest(`/api/settings/providers/${p.id}`, { method: 'DELETE' });
        await refreshSettings();
        showToast('上游已删除');
      } catch (err) {
        showToast(err.message || '删除上游失败');
      }
    },
  });
}

// ============ 助手编辑器 ============
const agentEditor = ref(null);

function openAgentEditor(agent = null) {
  const defaultModel = allModels.value[0];
  agentEditor.value = {
    id: agent?.id || '',
    name: agent?.name || '',
    icon: agent?.icon || 'bot',
    prompt: agent?.prompt || '',
    modelKey: agent ? `${agent.providerId}::${agent.modelId}` : defaultModel ? defaultModel.key : '',
    reasoningEffort: agent?.reasoningEffort || '',
    webPolicy: agent?.webPolicy || 'manual',
    workspacePermission: agent?.workspacePermission || 'off',
    siriPolicy: agent?.siriPolicy || 'manual',
    allowedToolIds: agent ? [...(agent.allowedToolIds || [])] : [],
    toolFilter: '',
    expandedServiceIds: [],
    error: '',
    saving: false,
  };
}

function getAgentEnabledTools(service) {
  return (service.tools || []).filter((t) => t.enabled !== false);
}

function getAgentVisibleTools(service) {
  const list = getAgentEnabledTools(service);
  const q = String(agentEditor.value?.toolFilter || '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((t) => String(t.toolName || '').toLowerCase().includes(q));
}

function getAgentSelectedEnabledCount(service) {
  const set = new Set(agentEditor.value?.allowedToolIds || []);
  return getAgentEnabledTools(service).filter((t) => set.has(t.id)).length;
}

function isAgentServiceExpanded(service) {
  if (!agentEditor.value) return false;
  const q = String(agentEditor.value.toolFilter || '').trim();
  if (q) {
    return getAgentVisibleTools(service).length > 0;
  }
  return agentEditor.value.expandedServiceIds.includes(service.id);
}

function toggleAgentServiceExpand(serviceId) {
  if (!agentEditor.value) return;
  const list = agentEditor.value.expandedServiceIds;
  const idx = list.indexOf(serviceId);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(serviceId);
}

function isServiceAllSelected(service) {
  const visible = getAgentVisibleTools(service);
  if (!visible.length || !agentEditor.value) return false;
  const set = new Set(agentEditor.value.allowedToolIds);
  return visible.every((t) => set.has(t.id));
}

function toggleServiceAllTools(service) {
  const visible = getAgentVisibleTools(service);
  if (!visible.length || !agentEditor.value) return;
  const ids = visible.map((t) => t.id);
  const current = new Set(agentEditor.value.allowedToolIds);
  const allChecked = ids.every((id) => current.has(id));
  if (allChecked) {
    for (const id of ids) current.delete(id);
  } else {
    for (const id of ids) current.add(id);
  }
  agentEditor.value.allowedToolIds = [...current];
}

function agentBindingDesc(agentId) {
  const parts = [];
  if (state.bindings.webDefaultAgentId === agentId) parts.push('网页');
  if (state.bindings.siriAgentId === agentId) parts.push('Siri');
  return parts.join(' 和 ');
}

function getModelDisplay(providerId, modelId) {
  const found = allModels.value.find((m) => m.providerId === providerId && m.modelId === modelId);
  return found ? `${found.providerName} · ${found.modelId}` : '模型不可用';
}

async function saveAgent() {
  const ed = agentEditor.value;
  if (!ed.name.trim()) {
    ed.error = '请输入助手名称';
    return;
  }
  if (!ed.prompt.trim()) {
    ed.error = '请填写提示词';
    return;
  }
  if (!ed.modelKey || !ed.modelKey.includes('::')) {
    ed.error = '请选择可用的默认模型';
    return;
  }
  const [providerId, modelId] = ed.modelKey.split('::');
  ed.error = '';
  ed.saving = true;
  try {
    const payload = {
      name: ed.name.trim(),
      icon: ed.icon,
      prompt: ed.prompt.trim(),
      providerId,
      modelId,
      reasoningEffort: ed.reasoningEffort || '',
      webPolicy: ed.webPolicy,
      workspacePermission: ed.workspacePermission,
      siriPolicy: ed.siriPolicy,
      allowedToolIds: ed.allowedToolIds,
    };
    if (ed.id) {
      await apiRequest(`/api/settings/agents/${ed.id}`, { method: 'PUT', body: payload });
    } else {
      await apiRequest('/api/settings/agents', { method: 'POST', body: payload });
    }
    agentEditor.value = null;
    await refreshSettings();
    showToast('助手已保存');
  } catch (err) {
    ed.error = err.message || '保存助手失败';
  } finally {
    ed.saving = false;
  }
}

function handleDeleteAgent(agent) {
  const bind = agentBindingDesc(agent.id);
  openConfirm({
    title: '删除助手',
    message: `确认删除「${agent.name}」？\n\n${bind ? `将解除 ${bind} 的默认绑定。` : '当前没有默认入口使用此助手。'}关联历史将保留为只读，待确认操作失效。`,
    confirmText: '删除助手',
    danger: true,
    onConfirm: async () => {
      try {
        await apiRequest(`/api/settings/agents/${agent.id}`, { method: 'DELETE' });
        await refreshSettings();
        showToast('助手已删除');
      } catch (err) {
        showToast(err.message || '删除助手失败');
      }
    },
  });
}

async function updateBinding(payload, message) {
  try {
    const res = await apiRequest('/api/settings/bindings', { method: 'PUT', body: payload });
    state.bindings = res.bindings;
    await refreshSettings();
    showToast(message);
  } catch (err) {
    showToast(err.message || '更新设置失败');
  }
}

function onAuxModelChange(val) {
  if (!val) {
    updateBinding({ auxProviderId: '', auxModelId: '' }, '辅助模型已清空');
    return;
  }
  const [auxProviderId, auxModelId] = val.split('::');
  updateBinding({ auxProviderId, auxModelId }, '辅助模型已更新');
}

// ============ MCP 编辑器 ============
const mcpEditor = ref(null);
const mcpTestResult = ref(null); // { name, ok, message }
const expandedMcpIds = ref(new Set()); // 默认不展开，点击 MCP 服务器头部后展开
const mcpToolFilters = ref({}); // serviceId -> { q: '', status: 'all' | 'enabled' | 'disabled' }
let mcpEditorSeq = 0;

function getMcpFilter(serviceId) {
  if (!mcpToolFilters.value[serviceId]) {
    mcpToolFilters.value[serviceId] = { q: '', status: 'all' };
  }
  return mcpToolFilters.value[serviceId];
}

function getFilteredMcpTools(service) {
  const f = getMcpFilter(service.id);
  const q = String(f.q || '').trim().toLowerCase();
  return (service.tools || []).filter((t) => {
    if (f.status === 'enabled' && t.enabled === false) return false;
    if (f.status === 'disabled' && t.enabled !== false) return false;
    if (!q) return true;
    return String(t.toolName || '').toLowerCase().includes(q);
  });
}

function toggleMcpExpand(serviceId) {
  const next = new Set(expandedMcpIds.value);
  if (next.has(serviceId)) next.delete(serviceId);
  else next.add(serviceId);
  expandedMcpIds.value = next;
}

function getMcpEnabledCount(service) {
  return (service.tools || []).filter((t) => t.enabled !== false).length;
}

function isMcpAllToolsEnabled(service) {
  const list = getFilteredMcpTools(service);
  return list.length > 0 && list.every((t) => t.enabled !== false);
}

function isMcpSomeToolsEnabled(service) {
  const list = getFilteredMcpTools(service);
  if (!list.length) return false;
  const cnt = list.filter((t) => t.enabled !== false).length;
  return cnt > 0 && cnt < list.length;
}

function getFilteredDraftTools() {
  const ed = mcpEditor.value;
  if (!ed) return [];
  const q = String(ed.toolFilter || '').trim().toLowerCase();
  if (!q) return ed.discoveredTools || [];
  return (ed.discoveredTools || []).filter((t) =>
    String(t.name || '').toLowerCase().includes(q),
  );
}

async function openMcpEditor(service = null) {
  const seq = ++mcpEditorSeq;
  mcpEditor.value = {
    id: service?.id || '',
    name: service?.name || '',
    kind: service?.kind || 'http',
    endpoint: service?.endpoint || '',
    auth: '',
    hasAuth: Boolean(service?.hasAuth),
    authLoaded: !service?.hasAuth,
    showAuth: false,
    loadingAuth: false,
    cmd: service?.cmd || '',
    argsText: service ? (service.args || []).join('\n') : '',
    envText: '',
    hasEnv: Boolean(service?.hasEnv),
    envLoaded: !service?.hasEnv,
    showEnv: false,
    loadingEnv: false,
    enabled: service ? Boolean(service.enabled) : true,
    testing: false,
    discovering: false,
    testStatus: null, // { ok, message }
    discoveredTools: service?.tools
      ? service.tools.map((t) => ({
          name: t.toolName,
          description: t.description || '',
          inputSchema: t.inputSchema,
        }))
      : [],
    hasDiscoveredChanges: false,
    toolFilter: '',
    error: '',
    saving: false,
  };
  if (service?.id && (service.hasAuth || service.hasEnv)) {
    if (service.hasAuth) mcpEditor.value.loadingAuth = true;
    if (service.hasEnv) mcpEditor.value.loadingEnv = true;
    try {
      const res = await apiRequest(`/api/settings/mcp/${service.id}/secret`);
      if (seq === mcpEditorSeq && mcpEditor.value) {
        if (service.hasAuth) {
          mcpEditor.value.auth = res.auth || '';
          mcpEditor.value.authLoaded = true;
        }
        if (service.hasEnv) {
          mcpEditor.value.envText = res.env || '';
          mcpEditor.value.envLoaded = true;
        }
      }
    } catch (err) {
      if (seq === mcpEditorSeq && mcpEditor.value) {
        showToast(err.message || '读取已保存凭据失败');
      }
    } finally {
      if (seq === mcpEditorSeq && mcpEditor.value) {
        mcpEditor.value.loadingAuth = false;
        mcpEditor.value.loadingEnv = false;
      }
    }
  }
}

function buildMcpDraftPayload(ed) {
  return {
    id: ed.id || '',
    kind: ed.kind,
    endpoint: ed.endpoint.trim(),
    auth: ed.auth,
    replaceAuth: ed.authLoaded,
    cmd: ed.cmd.trim(),
    args: ed.argsText,
    env: ed.envText,
    replaceEnv: ed.envLoaded,
  };
}

async function testMcpDraft() {
  const ed = mcpEditor.value;
  if (!ed) return;
  ed.error = '';
  ed.testStatus = null;
  ed.testing = true;
  try {
    const res = await apiRequest('/api/settings/mcp/test-draft', {
      method: 'POST',
      body: buildMcpDraftPayload(ed),
    });
    ed.testStatus = { ok: true, message: res.message || '连接成功' };
  } catch (err) {
    ed.testStatus = { ok: false, message: err.message || '连接失败' };
  } finally {
    ed.testing = false;
  }
}

async function discoverMcpDraft() {
  const ed = mcpEditor.value;
  if (!ed) return;
  ed.error = '';
  ed.testStatus = null;
  ed.discovering = true;
  try {
    const res = await apiRequest('/api/settings/mcp/discover-draft', {
      method: 'POST',
      body: buildMcpDraftPayload(ed),
    });
    ed.discoveredTools = res.tools || [];
    ed.hasDiscoveredChanges = true;
    ed.testStatus = {
      ok: true,
      message: `探测成功，发现 ${ed.discoveredTools.length} 个工具（保存服务后生效）`,
    };
  } catch (err) {
    ed.testStatus = { ok: false, message: err.message || '探测工具失败' };
  } finally {
    ed.discovering = false;
  }
}

async function toggleMcpSecret(field) {
  const ed = mcpEditor.value;
  if (!ed) return;
  const isAuth = field === 'auth';
  const showKey = isAuth ? 'showAuth' : 'showEnv';
  if (ed[showKey]) {
    ed[showKey] = false;
    return;
  }
  const hasSaved = isAuth ? ed.hasAuth : ed.hasEnv;
  const currentVal = isAuth ? ed.auth : ed.envText;
  const loadedKey = isAuth ? 'authLoaded' : 'envLoaded';
  const loadingKey = isAuth ? 'loadingAuth' : 'loadingEnv';
  if (ed.id && hasSaved && !currentVal && !ed[loadedKey]) {
    ed[loadingKey] = true;
    try {
      const res = await apiRequest(`/api/settings/mcp/${ed.id}/secret`);
      if (isAuth) ed.auth = res.auth || '';
      else ed.envText = res.env || '';
      ed[loadedKey] = true;
    } catch (err) {
      showToast(err.message || '读取凭据失败');
      return;
    } finally {
      ed[loadingKey] = false;
    }
  }
  ed[showKey] = true;
}

async function saveMcp() {
  const ed = mcpEditor.value;
  if (!ed.name.trim()) {
    ed.error = '请输入服务名称';
    return;
  }
  if (ed.kind === 'http' && !previewMcpEndpoint(ed.endpoint)) {
    ed.error = '请输入有效的 HTTP(S) 完整 MCP 端点';
    return;
  }
  if (ed.kind === 'stdio' && !ed.cmd.trim()) {
    ed.error = '请输入可执行程序名称或路径';
    return;
  }
  ed.error = '';
  ed.saving = true;
  try {
    const payload = {
      name: ed.name.trim(),
      kind: ed.kind,
      endpoint: ed.endpoint.trim(),
      auth: ed.auth,
      replaceAuth: ed.authLoaded,
      cmd: ed.cmd.trim(),
      args: ed.argsText,
      env: ed.envText,
      replaceEnv: ed.envLoaded,
      enabled: ed.enabled,
      ...(ed.hasDiscoveredChanges ? { discoveredTools: ed.discoveredTools } : {}),
    };
    const res = ed.id
      ? await apiRequest(`/api/settings/mcp/${ed.id}`, { method: 'PUT', body: payload })
      : await apiRequest('/api/settings/mcp', { method: 'POST', body: payload });
    mcpEditor.value = null;
    await refreshSettings();
    showToast(res.endpointChanged ? '服务已更换，请重新发现工具并授权' : 'MCP 服务已保存');
  } catch (err) {
    ed.error = err.message || '保存 MCP 服务失败';
  } finally {
    ed.saving = false;
  }
}

async function toggleMcpService(s) {
  try {
    await apiRequest(`/api/settings/mcp/${s.id}/toggle`, { method: 'POST' });
    await refreshSettings();
    showToast(s.enabled ? '服务已停用' : '服务已启用');
  } catch (err) {
    showToast(err.message || '操作失败');
  }
}

async function toggleMcpTool(service, tool, enabled) {
  try {
    await apiRequest(`/api/settings/mcp/${service.id}/tools/${tool.id}/toggle`, {
      method: 'POST',
      body: { enabled },
    });
    await refreshSettings();
    showToast(enabled ? `已启用工具「${tool.toolName}」` : `已禁用工具「${tool.toolName}」`);
  } catch (err) {
    await refreshSettings();
    showToast(err.message || '切换工具状态失败');
  }
}

async function setAllMcpToolsEnabled(service, enabled) {
  const visible = getFilteredMcpTools(service);
  if (!visible.length) return;
  const isFiltered = visible.length !== (service.tools?.length || 0);
  try {
    await apiRequest(`/api/settings/mcp/${service.id}/tools/enabled`, {
      method: 'PUT',
      body: isFiltered ? { enabled, toolIds: visible.map((t) => t.id) } : { enabled },
    });
    await refreshSettings();
    const scopeText = isFiltered ? `当前筛选的 ${visible.length} 个` : '全部';
    showToast(enabled ? `已启用「${service.name}」${scopeText}工具` : `已禁用「${service.name}」${scopeText}工具`);
  } catch (err) {
    await refreshSettings();
    showToast(err.message || '批量更新工具状态失败');
  }
}

async function testMcpService(s) {
  try {
    const res = await apiRequest(`/api/settings/mcp/${s.id}/test`, { method: 'POST' });
    mcpTestResult.value = { name: s.name, ok: true, message: res.message || '连接成功' };
  } catch (err) {
    mcpTestResult.value = { name: s.name, ok: false, message: err.message || '连接失败' };
  }
}

async function discoverMcpTools(s) {
  try {
    const res = await apiRequest(`/api/settings/mcp/${s.id}/discover`, { method: 'POST' });
    await refreshSettings();
    showToast(`已发现 ${res.count || 0} 个工具`);
  } catch (err) {
    showToast(err.message || '发现工具失败');
  }
}

function handleDeleteMcp(s) {
  openConfirm({
    title: '删除 MCP 服务',
    message: `删除「${s.name}」会移除相关助手授权，保留历史工具记录。`,
    confirmText: '删除',
    danger: true,
    onConfirm: async () => {
      try {
        await apiRequest(`/api/settings/mcp/${s.id}`, { method: 'DELETE' });
        await refreshSettings();
        showToast('服务已删除');
      } catch (err) {
        showToast(err.message || '删除失败');
      }
    },
  });
}

// ============ 快捷指令指南、Token 与访问密码 ============
const shortcutGuideOpen = ref(false);
const scriptTokenValue = ref('');
const scriptTokenLoading = ref(false);
const showScriptToken = ref(false);
const passwordForm = ref({
  currentPassword: '',
  newPassword: '',
  hasSavedPlain: false,
  loading: false,
  showCurrent: false,
  showNew: false,
  error: '',
  saving: false,
});
const shortcutSessionId = ref('');
const shortcutRequestId = ref('');

function genExampleUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function openShortcutGuide() {
  shortcutSessionId.value = genExampleUuid();
  shortcutRequestId.value = genExampleUuid();
  shortcutGuideOpen.value = true;
  loadScriptToken();
}

function refreshShortcutIds() {
  shortcutSessionId.value = genExampleUuid();
  shortcutRequestId.value = genExampleUuid();
}

const shortcutEndpointUrl = computed(() => `${window.location.origin}/api/shortcut/chat`);
const shortcutIsHttps = computed(() => window.location.protocol === 'https:');
const effectiveTokenPlaceholder = computed(() => scriptTokenValue.value || '<请先在访问安全生成脚本Token>');

const shortcutExampleJson = computed(() =>
  JSON.stringify(
    {
      session_id: shortcutSessionId.value || '本次启动的 UUID',
      request_id: shortcutRequestId.value || '本轮口述的 UUID',
      text: '你好，请简短介绍一下你自己',
    },
    null,
    2,
  ),
);

const shortcutPsExample = computed(() => {
  const token = effectiveTokenPlaceholder.value;
  const url = shortcutEndpointUrl.value;
  const lines = [];
  if (shortcutIsHttps.value) {
    lines.push('# 若使用自签名 HTTPS 证书，可保留下一行；已信任证书可删除');
    lines.push('[System.Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }');
  }
  lines.push(`$url = "${url}"`);
  lines.push('$headers = @{');
  lines.push('  "Content-Type"  = "application/json; charset=utf-8"');
  lines.push(`  "Authorization" = "Bearer ${token}"`);
  lines.push('}');
  lines.push('$body = @{');
  lines.push(`  session_id = "${shortcutSessionId.value || 'run-001'}"`);
  lines.push(`  request_id = "${shortcutRequestId.value || 'turn-001'}"`);
  lines.push('  text       = "你好，请简短介绍一下你自己"');
  lines.push('} | ConvertTo-Json -Compress');
  lines.push('$bytes = [System.Text.Encoding]::UTF8.GetBytes($body)');
  lines.push('Invoke-RestMethod -Uri $url -Method Post -Headers $headers -Body $bytes');
  return lines.join('\n');
});

const shortcutBashExample = computed(() => {
  const token = effectiveTokenPlaceholder.value;
  const url = shortcutEndpointUrl.value;
  const compactJson = JSON.stringify({
    session_id: shortcutSessionId.value || 'run-001',
    request_id: shortcutRequestId.value || 'turn-001',
    text: '你好，请简短介绍一下你自己',
  });
  const insecureFlag = shortcutIsHttps.value ? '-k ' : '';
  return [
    `curl ${insecureFlag}-sS -X POST "${url}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -H "Authorization: Bearer ${token}" \\`,
    `  -d '${compactJson}'`,
  ].join('\n');
});

async function loadScriptToken() {
  scriptTokenLoading.value = true;
  try {
    const res = await apiRequest('/api/auth/token');
    state.tokenConfigured = Boolean(res.configured);
    state.tokenCreatedAt = res.createdAt || null;
    scriptTokenValue.value = res.token || '';
  } catch {
    // 忽略加载失败
  } finally {
    scriptTokenLoading.value = false;
  }
}

async function handleIssueToken() {
  try {
    const res = await apiRequest('/api/auth/token', { method: 'POST' });
    state.tokenConfigured = true;
    state.tokenCreatedAt = res.createdAt;
    scriptTokenValue.value = res.token || '';
    showScriptToken.value = false;
    showToast('脚本 Token 已生成');
    if (state.settingsTab === 'security') loadAudit();
  } catch (err) {
    showToast(err.message || '生成 Token 失败');
  }
}

async function handleRevokeToken() {
  try {
    await apiRequest('/api/auth/token', { method: 'DELETE' });
    state.tokenConfigured = false;
    state.tokenCreatedAt = null;
    scriptTokenValue.value = '';
    showToast('脚本 Token 已撤销');
    if (state.settingsTab === 'security') loadAudit();
  } catch (err) {
    showToast(err.message || '撤销失败');
  }
}

let passwordLoadSeq = 0;

async function loadAccessPassword() {
  const seq = ++passwordLoadSeq;
  const pf = passwordForm.value;
  pf.error = '';
  pf.loading = Boolean(state.passwordInitialized);
  if (!state.passwordInitialized) {
    pf.currentPassword = '';
    pf.newPassword = '';
    pf.hasSavedPlain = false;
    pf.loading = false;
    return;
  }
  try {
    const res = await apiRequest('/api/auth/password');
    if (seq !== passwordLoadSeq) return;
    if (res.password) {
      pf.currentPassword = res.password;
      pf.newPassword = res.password;
      pf.hasSavedPlain = true;
    } else {
      pf.currentPassword = '';
      pf.newPassword = '';
      pf.hasSavedPlain = false;
    }
  } catch {
    // 忽略回显失败，仍可输入新密码保存
  } finally {
    if (seq === passwordLoadSeq) {
      pf.loading = false;
    }
  }
}

async function savePassword() {
  const pf = passwordForm.value;
  if (pf.newPassword.length < 8) {
    pf.error = '密码至少需要 8 个字符';
    return;
  }
  pf.error = '';
  pf.saving = true;
  try {
    const res = await apiRequest('/api/auth/password', {
      method: 'PUT',
      body: {
        currentPassword: pf.currentPassword,
        newPassword: pf.newPassword,
      },
    });
    // 主动通知支持 Credential Management API 的浏览器保存/更新密码
    try {
      if (typeof window !== 'undefined' && window.PasswordCredential && navigator.credentials?.store) {
        const cred = new window.PasswordCredential({
          id: 'LiteChat',
          name: 'LiteChat',
          password: pf.newPassword,
        });
        await navigator.credentials.store(cred);
      }
    } catch {
      // 浏览器不支持或用户取消时不影响保存流程
    }
    pf.currentPassword = pf.newPassword;
    pf.hasSavedPlain = true;
    state.passwordInitialized = true;
    showToast('访问密码已保存');
    if (res.requireRelogin) {
      disconnectSocket();
      state.authenticated = false;
      state.accessMode = '未登录';
      emit('close');
    } else {
      loadAudit();
    }
  } catch (err) {
    pf.error = err.message || '保存密码失败';
  } finally {
    pf.saving = false;
  }
}

async function copyValue(text) {
  const ok = await copyToClipboard(text);
  showToast(ok ? '已复制到剪贴板' : '复制失败，请手动复制');
}

// ============ 上游 AI 访问明细 ============
const upstreamLogs = ref([]);
const upstreamLogsLoading = ref(false);
const upstreamLogsTotal = ref(0);
const upstreamLogsMaxCount = ref(200);
const upstreamLogsMaxAllowed = ref(5000);
const upstreamLogMaxInput = ref('200');
const upstreamLogSavingConfig = ref(false);
const upstreamLogsHasMore = ref(false);
const upstreamLogsNextBeforeId = ref(null);
const upstreamLogPurpose = ref('');
const upstreamLogStatus = ref('');
const upstreamLogQuery = ref('');
const upstreamLogSelected = ref(null);
const upstreamLogLastId = ref(null);
const upstreamLogDetailLoading = ref(false);
const upstreamLogDetailTab = ref('request'); // request | response
const upstreamLogResMode = ref('formatted'); // formatted | raw
const upstreamLogConfirmClear = ref(false);

const logPurposeLabels = {
  chat: '主对话',
  aux: '辅助判定',
  models: '模型拉取',
};

const logStatusLabels = {
  pending: '请求中',
  completed: '完成',
  incomplete: '未完成',
  failed: '失败',
  timeout: '超时',
  aborted: '已中止',
  error: '异常',
};

const logNowTick = ref(Date.now());
let logTickTimer = null;

function formatPendingDuration(createdAt) {
  const sec = Math.max(0, (logNowTick.value - Number(createdAt || logNowTick.value)) / 1000);
  if (sec < 60) return `${sec.toFixed(0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

watch(
  () => upstreamLogs.value.some((item) => item.status === 'pending'),
  (hasPending) => {
    clearInterval(logTickTimer);
    logTickTimer = null;
    if (hasPending) {
      logNowTick.value = Date.now();
      logTickTimer = setInterval(() => {
        logNowTick.value = Date.now();
      }, 1000);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearInterval(logTickTimer);
  logTickTimer = null;
});

function formatJsonPretty(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'object') {
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }
  const text = String(raw);
  if (!text.trim()) return '';
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function formatLogUsageBrief(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const inp = usage.input_tokens;
  const out = usage.output_tokens;
  if (inp == null && out == null) return '';
  return `in ${inp ?? '-'} / out ${out ?? '-'}`;
}

function formatLogTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function logStatusChipClass(status) {
  if (status === 'pending') return 'log-chip-pending';
  if (status === 'completed') return 'on';
  if (status === 'failed' || status === 'error' || status === 'timeout') return 'log-chip-err';
  return 'orange';
}

async function loadUpstreamLogs(append = false) {
  if (upstreamLogsLoading.value) return;
  upstreamLogsLoading.value = true;
  if (!append) upstreamLogConfirmClear.value = false;
  try {
    const params = new URLSearchParams();
    params.set('limit', '50');
    if (upstreamLogPurpose.value) params.set('purpose', upstreamLogPurpose.value);
    if (upstreamLogStatus.value) params.set('status', upstreamLogStatus.value);
    if (upstreamLogQuery.value.trim()) params.set('q', upstreamLogQuery.value.trim());
    if (append && upstreamLogsNextBeforeId.value) params.set('beforeId', String(upstreamLogsNextBeforeId.value));
    const res = await apiRequest(`/api/settings/upstream-logs?${params.toString()}`);
    const list = res.logs || [];
    upstreamLogs.value = append ? [...upstreamLogs.value, ...list] : list;
    upstreamLogsHasMore.value = Boolean(res.hasMore);
    upstreamLogsNextBeforeId.value = res.nextBeforeId || null;
    upstreamLogsTotal.value = Number(res.total || 0);
    upstreamLogsMaxCount.value = Number(res.maxCount ?? 200);
    upstreamLogsMaxAllowed.value = Number(res.maxAllowedCount ?? 5000);
    if (!append) upstreamLogMaxInput.value = String(upstreamLogsMaxCount.value);
  } catch (err) {
    showToast(err.message || '读取访问明细失败');
  } finally {
    upstreamLogsLoading.value = false;
  }
}

async function saveUpstreamLogConfig() {
  const n = Number.parseInt(String(upstreamLogMaxInput.value ?? ''), 10);
  if (!Number.isFinite(n) || n < 0 || n > upstreamLogsMaxAllowed.value) {
    showToast(`请输入 0 至 ${upstreamLogsMaxAllowed.value} 之间的整数`);
    return;
  }
  upstreamLogSavingConfig.value = true;
  try {
    const res = await apiRequest('/api/settings/upstream-logs/config', {
      method: 'PUT',
      body: { maxCount: n },
    });
    upstreamLogsMaxCount.value = res.maxCount;
    upstreamLogMaxInput.value = String(res.maxCount);
    showToast(res.maxCount === 0 ? '已关闭记录并清空明细' : `已保存，最多保留 ${res.maxCount} 条`);
    upstreamLogSelected.value = null;
    await loadUpstreamLogs(false);
  } catch (err) {
    showToast(err.message || '保存配置失败');
  } finally {
    upstreamLogSavingConfig.value = false;
  }
}

async function openUpstreamLogDetail(item) {
  upstreamLogLastId.value = item.id;
  upstreamLogDetailLoading.value = true;
  upstreamLogDetailTab.value = 'request';
  upstreamLogResMode.value = item.stream ? 'formatted' : 'raw';
  try {
    const res = await apiRequest(`/api/settings/upstream-logs/${item.id}`);
    upstreamLogSelected.value = res.log || null;
  } catch (err) {
    showToast(err.message || '读取明细详情失败');
  } finally {
    upstreamLogDetailLoading.value = false;
  }
}

async function backToUpstreamLogList() {
  upstreamLogSelected.value = null;
  await nextTick();
  const activeEl = document.querySelector('.log-row.is-active');
  activeEl?.scrollIntoView({ block: 'nearest' });
}

async function handleDeleteUpstreamLog(id) {
  try {
    await apiRequest(`/api/settings/upstream-logs/${id}`, { method: 'DELETE' });
    upstreamLogs.value = upstreamLogs.value.filter((item) => item.id !== id);
    upstreamLogsTotal.value = Math.max(0, upstreamLogsTotal.value - 1);
    if (upstreamLogSelected.value?.id === id) upstreamLogSelected.value = null;
    if (upstreamLogLastId.value === id) upstreamLogLastId.value = null;
    showToast('已删除明细');
  } catch (err) {
    showToast(err.message || '删除失败');
  }
}

async function handleClearUpstreamLogs() {
  if (!upstreamLogConfirmClear.value) {
    upstreamLogConfirmClear.value = true;
    return;
  }
  try {
    await apiRequest('/api/settings/upstream-logs', { method: 'DELETE' });
    upstreamLogs.value = [];
    upstreamLogsTotal.value = 0;
    upstreamLogsHasMore.value = false;
    upstreamLogsNextBeforeId.value = null;
    upstreamLogSelected.value = null;
    upstreamLogLastId.value = null;
    upstreamLogConfirmClear.value = false;
    showToast('已清空访问明细');
  } catch (err) {
    showToast(err.message || '清空失败');
  }
}

function isJsonText(raw) {
  const text = String(raw || '').trim();
  if (!text) return false;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

const formattedSelectedReqBody = computed(() =>
  upstreamLogSelected.value ? formatJsonPretty(upstreamLogSelected.value.reqBodyText) : '',
);
const formattedSelectedResBody = computed(() => {
  const detail = upstreamLogSelected.value;
  if (!detail) return '';
  if (detail.stream && upstreamLogResMode.value === 'formatted' && detail.resSummary) {
    return formatJsonPretty(detail.resSummary);
  }
  return formatJsonPretty(detail.resBodyText);
});
const activeLogEditorContent = computed(() =>
  upstreamLogDetailTab.value === 'request'
    ? formattedSelectedReqBody.value
    : formattedSelectedResBody.value,
);
const activeLogEditorLanguage = computed(() => {
  const detail = upstreamLogSelected.value;
  if (!detail) return 'plaintext';
  if (upstreamLogDetailTab.value === 'request') {
    return isJsonText(detail.reqBodyText) ? 'json' : 'plaintext';
  }
  if (detail.stream && upstreamLogResMode.value === 'formatted' && detail.resSummary) {
    return 'json';
  }
  return isJsonText(detail.resBodyText) ? 'json' : 'plaintext';
});

// 暴露给父组件直接打开助手编辑弹窗
defineExpose({ openAgentEditor });
</script>

<template>
  <div class="modal-overlay is-settings">
    <div class="modal-card settings" role="dialog" aria-label="设置">
      <div class="settingsWrap" :class="{ 'nav-open': navOpen }">
        <button
          v-if="navOpen"
          type="button"
          class="settings-veil"
          aria-label="关闭设置菜单"
          @click="navOpen = false"
        ></button>

        <nav class="settingsNav" aria-label="设置分组">
          <button
            type="button"
            class="settingsBack"
            @click="emit('close')"
          >
            <Icon name="back" :size="18" />
            <span>返回应用</span>
          </button>
          <h2>设置</h2>
          <button
            v-for="item in navItems"
            :key="item.key"
            class="item"
            :aria-current="state.settingsTab === item.key ? 'true' : undefined"
            @click="selectTab(item.key)"
          >
            <Icon :name="item.icon" :size="19" />
            {{ item.label }}
          </button>
        </nav>

        <section class="settingsPanel">
          <div class="dhead">
            <button
              type="button"
              class="ico settingsMenuBtn"
              aria-label="打开设置菜单"
              :aria-expanded="navOpen ? 'true' : 'false'"
              @click="navOpen = true"
            >
              <Icon name="panel" :size="20" />
            </button>
            <h2>{{ currentTitle }}</h2>
            <button
              type="button"
              class="settingsMobileBack"
              @click="emit('close')"
            >
              <Icon name="back" :size="17" />
              <span>返回应用</span>
            </button>
          </div>

          <div class="body stack" :class="{ 'is-log-detail': state.settingsTab === 'upstreamLogs' && upstreamLogSelected }">
            <!-- 1. 上游与模型 -->
            <template v-if="state.settingsTab === 'models'">
              <div class="between section">
                <b>模型服务 · {{ state.providers.length }}</b>
                <button class="link" @click="openProviderEditor(null)">
                  <Icon name="plus" :size="17" />添加上游
                </button>
              </div>
              <div class="block">
                <div v-if="!state.providers.length" class="empty">尚未配置上游</div>
                <div v-for="p in state.providers" :key="p.id">
                  <div class="config">
                    <AgentFace name="server" color="gray" />
                    <div class="grow">
                      <div class="row wrap">
                        <b>{{ p.name }}</b>
                        <span v-if="p.isPlainHttp" class="chip orange">HTTP</span>
                        <span v-if="p.hasKey" class="chip on">已设密钥</span>
                      </div>
                      <small>{{ p.baseUrl }}</small>
                    </div>
                    <button class="ico" :aria-label="`编辑 ${p.name}`" @click="openProviderEditor(p)">
                      <Icon name="pen" :size="18" />
                    </button>
                    <button class="ico delete" :aria-label="`删除 ${p.name}`" @click="handleDeleteProvider(p)">
                      <Icon name="trash" :size="18" />
                    </button>
                  </div>
                  <div class="chips">
                    <span v-for="m in p.models" :key="m.modelId" class="chip">
                      {{ m.modelId }}
                    </span>
                    <span v-if="!p.models.length" class="chip">暂无模型</span>
                  </div>
                </div>
              </div>
              <div class="notice info">
                对话使用 OpenAI Responses API，绝不自动补 <code>/v1</code>。同名模型按「上游 + 模型 ID」区分，图片与工具能力需单独勾选。密钥保存后仅显示掩码。
              </div>
            </template>

            <!-- 2. 助手 -->
            <template v-else-if="state.settingsTab === 'agents'">
              <div class="field">
                <label for="webDefaultSelect">网页默认助手</label>
                <select
                  id="webDefaultSelect"
                  class="input"
                  :value="state.bindings.webDefaultAgentId"
                  @change="updateBinding({ webDefaultAgentId: $event.target.value }, '网页默认助手已更新')"
                >
                  <option value="">未设置</option>
                  <option v-for="a in state.agents" :key="a.id" :value="a.id">{{ a.name }}</option>
                </select>
              </div>
              <p class="info">仅预选网页新对话的助手，不影响 Siri 或已有会话。</p>

              <div class="between section">
                <b>全部助手 · {{ state.agents.length }}</b>
                <button class="link" @click="openAgentEditor(null)">
                  <Icon name="plus" :size="17" />添加助手
                </button>
              </div>
              <div class="block">
                <div v-if="!state.agents.length" class="empty">还没有助手，添加后即可开始对话。</div>
                <div v-for="a in state.agents" :key="a.id">
                  <div class="config">
                    <AgentFace :name="a.icon" />
                    <div class="grow">
                      <div class="row wrap"><b>{{ a.name }}</b></div>
                      <small>{{ getModelDisplay(a.providerId, a.modelId) }}</small>
                      <div class="chips">
                        <span v-if="state.bindings.webDefaultAgentId === a.id" class="chip orange">网页默认</span>
                        <span v-if="state.bindings.siriAgentId === a.id" class="chip on">Siri 使用中</span>
                      </div>
                    </div>
                    <button class="ico" :aria-label="`编辑 ${a.name}`" @click="openAgentEditor(a)">
                      <Icon name="pen" :size="18" />
                    </button>
                    <button class="ico delete" :aria-label="`删除 ${a.name}`" @click="handleDeleteAgent(a)">
                      <Icon name="trash" :size="18" />
                    </button>
                  </div>
                </div>
              </div>
            </template>

            <!-- 3. Siri / 快捷指令 -->
            <template v-else-if="state.settingsTab === 'siri'">
              <div class="config">
                <AgentFace name="wave" />
                <div class="grow">
                  <b>快捷指令对话</b>
                  <small>每次启动创建新会话，独立于网页默认助手。</small>
                </div>
                <button class="btn" @click="openShortcutGuide">配置指南</button>
              </div>

              <div class="field">
                <label for="siriAgentSelect">Siri 助手</label>
                <select
                  id="siriAgentSelect"
                  class="input"
                  :value="state.bindings.siriAgentId"
                  @change="updateBinding({ siriAgentId: $event.target.value }, 'Siri 助手已更新')"
                >
                  <option value="">未设置</option>
                  <option v-for="a in state.agents" :key="a.id" :value="a.id">{{ a.name }}</option>
                </select>
              </div>

              <template v-if="siriAgent">
                <div class="block">
                  <div class="between">
                    <span class="muted">默认模型</span>
                    <b>{{ getModelDisplay(siriAgent.providerId, siriAgent.modelId) }}</b>
                  </div>
                  <div class="between">
                    <span class="muted">脚本工具策略</span>
                    <span class="chip orange">{{ policyLabels[siriAgent.siriPolicy] }}</span>
                  </div>
                </div>
                <div class="between">
                  <span class="info">助手配置与网页共享。</span>
                  <button class="link" @click="openAgentEditor(siriAgent)">
                    编辑助手 <Icon name="right" :size="15" />
                  </button>
                </div>
              </template>
              <div v-else class="notice warn">
                请先选择 Siri 助手，未设置时不会回退到网页默认助手。
              </div>

              <div class="field">
                <label for="auxModelSelect">辅助模型</label>
                <select
                  id="auxModelSelect"
                  class="input"
                  :value="auxModelValue"
                  @change="onAuxModelChange($event.target.value)"
                >
                  <option value="">未设置</option>
                  <option v-for="m in allModels" :key="m.key" :value="m.key">
                    {{ m.providerName }} · {{ m.modelId }}
                  </option>
                </select>
              </div>
              <p class="info">
                仅判断对工具操作的自然语言授权，不读取完整对话，不使用任何工具。{{ !auxModelValue ? '未设置时手动确认无法执行。' : '' }}
              </p>
            </template>

            <!-- 4. MCP -->
            <template v-else-if="state.settingsTab === 'mcp'">
              <div class="between section">
                <b>MCP 服务 · {{ state.services.length }}</b>
                <button class="link" @click="openMcpEditor(null)">
                  <Icon name="plus" :size="17" />添加服务
                </button>
              </div>
              <div class="block">
                <div v-if="!state.services.length" class="empty">没有配置 MCP 服务</div>
                <div v-for="s in state.services" :key="s.id">
                  <div
                    class="config mcp-card-head"
                    role="button"
                    tabindex="0"
                    :aria-expanded="expandedMcpIds.has(s.id)"
                    @click="toggleMcpExpand(s.id)"
                    @keydown.enter.prevent="toggleMcpExpand(s.id)"
                    @keydown.space.prevent="toggleMcpExpand(s.id)"
                  >
                    <Icon
                      name="right"
                      :size="16"
                      class="mcp-chevron"
                      :class="{ 'is-open': expandedMcpIds.has(s.id) }"
                    />
                    <AgentFace :name="s.kind === 'http' ? 'globe' : 'code'" color="gray" />
                    <div class="grow">
                      <div class="row wrap">
                        <b>{{ s.name }}</b>
                        <span class="chip" :class="s.enabled ? 'on' : ''">
                          {{ s.enabled ? '已启用' : '已停用' }}
                        </span>
                      </div>
                      <small>
                        {{ serviceKindLabels[s.kind] }} · 已启用 {{ getMcpEnabledCount(s) }} / {{ s.tools.length }} 个工具
                      </small>
                    </div>
                    <button
                      class="ico"
                      :aria-label="`编辑 ${s.name}`"
                      @click.stop="openMcpEditor(s)"
                    >
                      <Icon name="pen" :size="18" />
                    </button>
                    <button
                      class="ico delete"
                      :aria-label="`删除 ${s.name}`"
                      @click.stop="handleDeleteMcp(s)"
                    >
                      <Icon name="trash" :size="18" />
                    </button>
                  </div>

                  <div v-if="expandedMcpIds.has(s.id)" class="mcp-panel-body stack">
                    <template v-if="s.tools.length">
                      <div class="mcp-filter-bar">
                        <input
                          v-model="getMcpFilter(s.id).q"
                          type="search"
                          class="input grow mcp-filter-input"
                          autocomplete="off"
                          placeholder="快速过滤工具名称…"
                          :aria-label="`过滤 ${s.name} 的工具`"
                        />
                        <div class="mcp-state-tabs" role="group" aria-label="按状态筛选">
                          <button
                            type="button"
                            :class="{ active: getMcpFilter(s.id).status === 'all' }"
                            @click="getMcpFilter(s.id).status = 'all'"
                          >
                            全部
                          </button>
                          <button
                            type="button"
                            :class="{ active: getMcpFilter(s.id).status === 'enabled' }"
                            @click="getMcpFilter(s.id).status = 'enabled'"
                          >
                            已启用
                          </button>
                          <button
                            type="button"
                            :class="{ active: getMcpFilter(s.id).status === 'disabled' }"
                            @click="getMcpFilter(s.id).status = 'disabled'"
                          >
                            已禁用
                          </button>
                        </div>
                      </div>

                      <div class="mcp-tool-list">
                        <div class="between mcp-tool-head">
                          <label class="tick">
                            <input
                              type="checkbox"
                              :disabled="!getFilteredMcpTools(s).length"
                              :checked="isMcpAllToolsEnabled(s)"
                              :indeterminate.prop="isMcpSomeToolsEnabled(s)"
                              @change="setAllMcpToolsEnabled(s, $event.target.checked)"
                            />
                            <b>
                              {{
                                getFilteredMcpTools(s).length === s.tools.length
                                  ? '全选启用'
                                  : `全选当前筛选（${getFilteredMcpTools(s).length}）`
                              }}
                            </b>
                          </label>
                          <small>
                            显示 {{ getFilteredMcpTools(s).length }} / {{ s.tools.length }}
                          </small>
                        </div>
                        <div v-if="!getFilteredMcpTools(s).length" class="empty small" style="padding:18px 0">
                          没有匹配的工具
                        </div>
                        <label
                          v-for="t in getFilteredMcpTools(s)"
                          :key="t.id"
                          class="tick tool-tick"
                          :class="{ 'is-disabled': t.enabled === false }"
                        >
                          <input
                            type="checkbox"
                            :checked="t.enabled !== false"
                            @change="toggleMcpTool(s, t, $event.target.checked)"
                          />
                          <span class="tool-tick-text">
                            <span class="row wrap">
                              <span>{{ t.toolName }}</span>
                              <span v-if="t.enabled === false" class="chip">已禁用</span>
                            </span>
                            <small v-if="t.description">{{ t.description }}</small>
                          </span>
                        </label>
                      </div>
                    </template>
                    <small v-else class="info">暂无工具，请点击下方「发现工具」。</small>

                    <div class="between wrap">
                      <button class="link" @click="toggleMcpService(s)">
                        {{ s.enabled ? '停用服务' : '启用服务' }}
                      </button>
                      <div class="actions">
                        <button class="btn" @click="testMcpService(s)">测试连接</button>
                        <button class="btn" @click="discoverMcpTools(s)">发现工具</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              <div class="notice info">
                工具需要在助手设置中单独授权。手动模式下，每次操作都需要确认。
                <br />
                <button class="link" @click="state.settingsTab = 'agents'">
                  管理助手授权 <Icon name="right" :size="15" />
                </button>
              </div>
            </template>

            <!-- 5. 访问安全 -->
            <template v-else-if="state.settingsTab === 'security'">
              <div class="notice">
                <div class="row">
                  <Icon name="lock" :size="18" />
                  <b>{{ state.accessMode }}</b>
                  <span class="chip on">完整权限</span>
                </div>
                <p class="info" style="margin-top:8px">
                  受信任的内网直连免登录。回环、带代理头及外网访问需独立认证，请仅向可信设备开放直连端口。
                </p>
              </div>

              <div class="between section"><b>网页访问</b></div>
              <div class="block">
                <div>
                  <form class="stack" style="gap:12px" autocomplete="on" @submit.prevent="savePassword">
                    <div class="between wrap">
                      <div>
                        <b>访问密码</b>
                        <p class="info">
                          {{ state.passwordInitialized ? '已设置 · 修改后外部登录将失效' : '尚未设置 · 外部登录当前不可用' }}
                        </p>
                      </div>
                      <span class="chip" :class="state.passwordInitialized ? 'on' : ''">
                        {{ state.passwordInitialized ? '已设置' : '未设置' }}
                      </span>
                    </div>
                    <input
                      type="text"
                      name="username"
                      value="LiteChat"
                      autocomplete="username"
                      tabindex="-1"
                      aria-hidden="true"
                      class="sr-only"
                      readonly
                    />
                    <div v-if="state.passwordInitialized && !state.trustedLan && !passwordForm.hasSavedPlain && !passwordForm.loading" class="field">
                      <label for="settings-curr-pass">当前密码</label>
                      <div class="secret-wrap">
                        <input
                          id="settings-curr-pass"
                          v-model="passwordForm.currentPassword"
                          :type="passwordForm.showCurrent ? 'text' : 'password'"
                          name="current-password"
                          class="input"
                          placeholder="请输入当前密码"
                          autocomplete="current-password"
                        />
                        <button
                          type="button"
                          class="ico secret-toggle"
                          :title="passwordForm.showCurrent ? '隐藏密码' : '显示密码'"
                          :aria-label="passwordForm.showCurrent ? '隐藏密码' : '显示密码'"
                          @click="passwordForm.showCurrent = !passwordForm.showCurrent"
                        >
                          <Icon :name="passwordForm.showCurrent ? 'eyeOff' : 'eye'" :size="18" />
                        </button>
                      </div>
                    </div>
                    <div class="row">
                      <div class="secret-wrap grow">
                        <input
                          id="settings-new-pass"
                          v-model="passwordForm.newPassword"
                          :type="passwordForm.showNew ? 'text' : 'password'"
                          name="new-password"
                          class="input"
                          :placeholder="passwordForm.loading ? '正在读取当前密码…' : '至少 8 个字符'"
                          autocomplete="new-password"
                          aria-label="访问密码"
                        />
                        <button
                          type="button"
                          class="ico secret-toggle"
                          :title="passwordForm.showNew ? '隐藏密码' : '显示密码'"
                          :aria-label="passwordForm.showNew ? '隐藏密码' : '显示密码'"
                          @click="passwordForm.showNew = !passwordForm.showNew"
                        >
                          <Icon :name="passwordForm.showNew ? 'eyeOff' : 'eye'" :size="18" />
                        </button>
                      </div>
                      <button type="submit" class="primary" style="flex:none" :disabled="passwordForm.saving">
                        {{ passwordForm.saving ? '保存中…' : '保存密码' }}
                      </button>
                    </div>
                    <small v-if="state.passwordInitialized && !passwordForm.loading && !passwordForm.hasSavedPlain" class="info">
                      旧密码仅存不可逆哈希，暂无法回显；重新保存后即可查看。
                    </small>
                    <span v-if="passwordForm.error" class="error" role="alert">{{ passwordForm.error }}</span>
                  </form>
                </div>
              </div>

              <div class="between section"><b>脚本 Token</b></div>
              <div class="block">
                <div class="stack" style="gap:10px">
                  <div class="between wrap">
                    <div>
                      <span class="chip" :class="state.tokenConfigured ? 'on' : ''">
                        {{ state.tokenConfigured ? '已启用' : '未创建' }}
                      </span>
                      <small v-if="state.tokenCreatedAt">　生成于 {{ formatTime(state.tokenCreatedAt) }}</small>
                      <small v-else>　仅限快捷指令对话</small>
                    </div>
                    <div class="actions">
                      <button v-if="state.tokenConfigured" class="btn delete" @click="handleRevokeToken">
                        撤销
                      </button>
                      <button class="btn" @click="handleIssueToken">
                        {{ state.tokenConfigured ? '重新生成' : '生成 Token' }}
                      </button>
                    </div>
                  </div>
                  <div v-if="state.tokenConfigured && scriptTokenValue" class="row">
                    <div class="secret-wrap grow">
                      <input
                        type="text"
                        readonly
                        class="input"
                        :class="{ 'secret-mask': !showScriptToken }"
                        style="font-family:Consolas,monospace"
                        :value="scriptTokenValue"
                        aria-label="脚本 Token"
                      />
                      <button
                        type="button"
                        class="ico secret-toggle"
                        :title="showScriptToken ? '隐藏 Token' : '显示 Token'"
                        :aria-label="showScriptToken ? '隐藏 Token' : '显示 Token'"
                        @click="showScriptToken = !showScriptToken"
                      >
                        <Icon :name="showScriptToken ? 'eyeOff' : 'eye'" :size="18" />
                      </button>
                    </div>
                    <button type="button" class="btn" @click="copyValue(scriptTokenValue)">
                      <Icon name="copy" :size="16" />复制
                    </button>
                  </div>
                  <small v-else-if="state.tokenConfigured && !scriptTokenLoading" class="info">
                    当前为旧版摘要记录，点击「重新生成」即可在页面直接查看和复制。
                  </small>
                </div>
              </div>

              <div class="between section"><b>访问记录</b></div>
              <div class="block">
                <div v-if="!auditLogs.length" class="empty">暂无记录</div>
                <div v-for="log in auditLogs" :key="log.id" class="between">
                  <div>
                    {{ log.entry === 'siri' ? '快捷指令' : '网页' }} · {{ log.sourceIp }}
                    <small>　{{ log.eventType }} · {{ formatTime(log.createdAt) }}</small>
                  </div>
                  <span class="chip" :class="log.result === 'success' ? 'on' : 'orange'">
                    {{ log.result }}
                  </span>
                </div>
              </div>
            </template>

            <!-- 6. 上游 AI 访问明细 -->
            <template v-else-if="state.settingsTab === 'upstreamLogs'">
              <template v-if="upstreamLogSelected">
                <div class="between wrap">
                  <button type="button" class="btn" @click="backToUpstreamLogList">
                    <Icon name="back" :size="16" />返回列表
                  </button>
                  <button type="button" class="btn delete" @click="handleDeleteUpstreamLog(upstreamLogSelected.id)">
                    <Icon name="trash" :size="16" />删除此条
                  </button>
                </div>

                <div class="block">
                  <div class="stack" style="gap:10px">
                    <div class="row wrap" style="gap:6px">
                      <span class="chip orange">{{ logPurposeLabels[upstreamLogSelected.purpose] || upstreamLogSelected.purpose }}</span>
                      <span class="chip" :class="logStatusChipClass(upstreamLogSelected.status)">
                        {{ upstreamLogSelected.httpStatus || '-' }} · {{ logStatusLabels[upstreamLogSelected.status] || upstreamLogSelected.status }}
                      </span>
                      <span class="chip">{{ upstreamLogSelected.method }}</span>
                      <span class="chip">{{ upstreamLogSelected.stream ? '流式 SSE' : '非流式' }}</span>
                      <span v-if="upstreamLogSelected.durationMs != null" class="chip">{{ upstreamLogSelected.durationMs }} ms</span>
                      <span class="chip">{{ formatLogTime(upstreamLogSelected.createdAt) }}</span>
                    </div>
                    <div class="info" style="font-family:Consolas,monospace">{{ upstreamLogSelected.url }}</div>
                    <div class="chips">
                      <span v-if="upstreamLogSelected.providerName" class="chip">上游：{{ upstreamLogSelected.providerName }}</span>
                      <span v-if="upstreamLogSelected.modelId" class="chip">模型：{{ upstreamLogSelected.modelId }}</span>
                      <span v-if="upstreamLogSelected.responseId" class="chip">响应 ID：{{ upstreamLogSelected.responseId }}</span>
                      <span class="chip">请求：{{ formatFileSize(upstreamLogSelected.reqSize) }}</span>
                      <span class="chip">响应：{{ formatFileSize(upstreamLogSelected.resSize) }}</span>
                      <span v-if="formatLogUsageBrief(upstreamLogSelected.usage)" class="chip">
                        Token：{{ formatLogUsageBrief(upstreamLogSelected.usage) }}
                      </span>
                    </div>
                    <div v-if="upstreamLogSelected.errorText" class="notice warn">
                      {{ upstreamLogSelected.errorText }}
                    </div>
                  </div>
                </div>

                <div class="log-editor-card">
                  <div class="log-editor-bar">
                    <div class="log-detail-tabs" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        :aria-selected="upstreamLogDetailTab === 'request' ? 'true' : 'false'"
                        :class="{ active: upstreamLogDetailTab === 'request' }"
                        @click="upstreamLogDetailTab = 'request'"
                      >
                        请求体
                      </button>
                      <button
                        type="button"
                        role="tab"
                        :aria-selected="upstreamLogDetailTab === 'response' ? 'true' : 'false'"
                        :class="{ active: upstreamLogDetailTab === 'response' }"
                        @click="upstreamLogDetailTab = 'response'"
                      >
                        响应体
                      </button>
                    </div>
                    <div class="row wrap" style="gap:8px">
                      <div v-if="upstreamLogDetailTab === 'response' && upstreamLogSelected.stream" class="mcp-state-tabs">
                        <button
                          type="button"
                          :class="{ active: upstreamLogResMode === 'formatted' }"
                          @click="upstreamLogResMode = 'formatted'"
                        >
                          格式化汇总
                        </button>
                        <button
                          type="button"
                          :class="{ active: upstreamLogResMode === 'raw' }"
                          @click="upstreamLogResMode = 'raw'"
                        >
                          原始 SSE
                        </button>
                      </div>
                      <button type="button" class="btn" style="min-height:34px;padding:0 10px;font-size:12px" @click="copyValue(activeLogEditorContent)">
                        <Icon name="copy" :size="15" />复制
                      </button>
                    </div>
                  </div>
                  <div class="log-editor-pane">
                    <CodeEditor
                      :model-value="activeLogEditorContent || ''"
                      :language="activeLogEditorLanguage"
                      readonly
                    />
                  </div>
                </div>
              </template>

              <template v-else>
                <div class="block">
                  <div class="stack" style="gap:12px">
                    <div class="between wrap">
                      <div>
                        <b>保留配置</b>
                        <p class="info">
                          独立数据库存储完整原始请求与响应（{{ upstreamLogsTotal }} / {{ upstreamLogsMaxCount }} 条，设为 0 关闭记录）
                        </p>
                      </div>
                      <form class="row" style="gap:8px" @submit.prevent="saveUpstreamLogConfig">
                        <input
                          v-model="upstreamLogMaxInput"
                          type="number"
                          min="0"
                          :max="upstreamLogsMaxAllowed"
                          class="input"
                          style="width:104px;min-height:38px;padding:6px 10px"
                          aria-label="保留条数"
                        />
                        <button type="submit" class="primary" style="min-height:38px" :disabled="upstreamLogSavingConfig">
                          保存
                        </button>
                      </form>
                    </div>

                    <div class="log-toolbar">
                      <select v-model="upstreamLogPurpose" class="input log-select" @change="loadUpstreamLogs(false)">
                        <option value="">全部用途</option>
                        <option value="chat">主对话</option>
                        <option value="aux">辅助判定</option>
                        <option value="models">模型拉取</option>
                      </select>
                      <select v-model="upstreamLogStatus" class="input log-select" @change="loadUpstreamLogs(false)">
                        <option value="">全部状态</option>
                        <option value="pending">请求中</option>
                        <option value="completed">完成</option>
                        <option value="incomplete">未完成</option>
                        <option value="failed">失败</option>
                        <option value="timeout">超时</option>
                        <option value="aborted">已中止</option>
                        <option value="error">异常</option>
                      </select>
                      <input
                        v-model="upstreamLogQuery"
                        type="search"
                        class="input log-search"
                        placeholder="搜索模型 / URL / 上游 / 错误"
                        @keydown.enter="loadUpstreamLogs(false)"
                      />
                      <button type="button" class="btn" style="min-height:38px" :disabled="upstreamLogsLoading" @click="loadUpstreamLogs(false)">
                        刷新
                      </button>
                      <template v-if="upstreamLogConfirmClear">
                        <button type="button" class="destruct" style="min-height:38px" @click="handleClearUpstreamLogs">
                          确认清空
                        </button>
                        <button type="button" class="btn" style="min-height:38px" @click="upstreamLogConfirmClear = false">
                          取消
                        </button>
                      </template>
                      <button
                        v-else
                        type="button"
                        class="btn delete"
                        style="min-height:38px"
                        :disabled="!upstreamLogs.length"
                        @click="handleClearUpstreamLogs"
                      >
                        清空
                      </button>
                    </div>
                  </div>
                </div>

                <div class="block">
                  <div v-if="upstreamLogsLoading && !upstreamLogs.length" class="empty">正在加载明细…</div>
                  <div v-else-if="!upstreamLogs.length" class="empty">暂无上游访问明细</div>
                  <div
                    v-for="item in upstreamLogs"
                    :key="item.id"
                    class="log-row"
                    :class="{ 'is-active': upstreamLogLastId === item.id }"
                    role="button"
                    tabindex="0"
                    @click="openUpstreamLogDetail(item)"
                    @keydown.enter="openUpstreamLogDetail(item)"
                  >
                    <div class="between wrap" style="gap:6px">
                      <div class="row wrap" style="gap:6px;min-width:0">
                        <span class="chip orange">{{ logPurposeLabels[item.purpose] || item.purpose }}</span>
                        <b class="ell">{{ item.modelId || item.providerName || item.url }}</b>
                        <small v-if="item.modelId && item.providerName">{{ item.providerName }}</small>
                      </div>
                      <div class="row" style="gap:6px;flex:none">
                        <span class="chip" :class="logStatusChipClass(item.status)">
                          {{ item.httpStatus || '-' }} · {{ logStatusLabels[item.status] || item.status }}
                        </span>
                        <small v-if="item.status === 'pending'" style="font-variant-numeric:tabular-nums">{{ formatPendingDuration(item.createdAt) }}</small>
                        <small v-else-if="item.durationMs != null">{{ item.durationMs }} ms</small>
                      </div>
                    </div>
                    <div class="between wrap" style="gap:6px;margin-top:5px">
                      <small class="ell" style="font-family:Consolas,monospace">{{ item.method }} {{ item.url }}</small>
                      <small style="flex:none">
                        <template v-if="formatLogUsageBrief(item.usage)">{{ formatLogUsageBrief(item.usage) }} · </template>
                        {{ formatFileSize(item.reqSize + item.resSize) }} · {{ formatLogTime(item.createdAt) }}
                      </small>
                    </div>
                  </div>
                </div>

                <button
                  v-if="upstreamLogsHasMore"
                  type="button"
                  class="btn"
                  :disabled="upstreamLogsLoading"
                  @click="loadUpstreamLogs(true)"
                >
                  {{ upstreamLogsLoading ? '加载中…' : '加载更多' }}
                </button>
                <div v-if="upstreamLogDetailLoading" class="info" style="text-align:center">正在加载详情…</div>
              </template>
            </template>
          </div>
        </section>
      </div>
    </div>
  </div>

  <!-- 子弹窗：上游编辑 -->
  <div v-if="providerEditor" class="modal-overlay" style="z-index:40" @click.self="providerEditor = null">
    <div class="modal-card wide" role="dialog" :aria-label="providerEditor.id ? '编辑上游' : '添加上游'">
      <div class="dhead">
        <h2>{{ providerEditor.id ? '编辑上游' : '添加上游' }}</h2>
        <button class="ico" aria-label="关闭" @click="providerEditor = null"><Icon name="close" :size="18" /></button>
      </div>
      <div class="body stack">
        <div class="field">
          <label>上游名称</label>
          <input v-model="providerEditor.name" class="input" placeholder="例如：本地服务" />
        </div>
        <div class="field">
          <label>基础地址</label>
          <input v-model="providerEditor.baseUrl" class="input" placeholder="192.168.1.20:8000/v1" />
          <small>缺省协议为 HTTP，不会自动追加 /v1。</small>
        </div>
        <div v-if="editorPreviewUrl" class="notice info">
          POST　{{ editorPreviewUrl }}/responses<br />
          GET　 {{ editorPreviewUrl }}/models
          <template v-if="editorPreviewUrl.startsWith('http://')">
            <br /><b class="status">HTTP 将明文传输消息、图片和密钥。</b>
          </template>
        </div>
        <div v-else-if="providerEditor.baseUrl.trim()" class="error">
          地址格式不正确，请检查协议、路径前缀（不能包含账号密码、查询串或片段）。
        </div>
        <div class="field">
          <label>API 密钥（可选）</label>
          <div class="secret-wrap">
            <input
              v-model="providerEditor.apiKey"
              type="text"
              name="litechat_api_key"
              class="input"
              :class="{ 'secret-mask': !providerEditor.showSecret && providerEditor.apiKey }"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              :placeholder="providerEditor.loadingSecret ? '正在加载…' : '留空保存即清空'"
              @input="providerEditor.secretLoaded = true"
            />
            <button
              type="button"
              class="ico secret-toggle"
              :disabled="providerEditor.loadingSecret || (!providerEditor.apiKey && !providerEditor.hasKey)"
              :title="providerEditor.showSecret ? '隐藏密钥' : '显示密钥'"
              :aria-label="providerEditor.showSecret ? '隐藏密钥' : '显示密钥'"
              @click="toggleProviderSecret"
            >
              <Icon :name="providerEditor.showSecret ? 'eyeOff' : 'eye'" :size="18" />
            </button>
          </div>
        </div>
        <div class="between wrap">
          <b>模型列表</b>
          <div class="row">
            <button class="link" @click="addManualModel"><Icon name="plus" :size="16" />手动添加</button>
            <button class="btn" :disabled="providerEditor.fetching" @click="fetchModelsFromUpstream">
              <Icon name="download" :size="16" />{{ providerEditor.fetching ? '拉取中…' : '拉取模型' }}
            </button>
          </div>
        </div>
        <div v-if="!providerEditor.models.length" class="info">可手动输入模型 ID，或从上游拉取后选择导入。</div>
        <div v-for="(m, i) in providerEditor.models" :key="i" class="row modelRow">
          <input v-model="m.modelId" class="input grow" placeholder="模型 ID" :aria-label="`模型 ID ${i + 1}`" />
          <label class="tick"><input v-model="m.supportsVision" type="checkbox" />图片</label>
          <label class="tick"><input v-model="m.supportsTools" type="checkbox" />工具</label>
          <label class="tick"><input v-model="m.supportsReasoning" type="checkbox" />思考</label>
          <button class="ico delete" :aria-label="`移除模型 ${i + 1}`" @click="providerEditor.models.splice(i, 1)">
            <Icon name="close" :size="18" />
          </button>
        </div>
        <span v-if="providerEditor.error" class="error" role="alert">{{ providerEditor.error }}</span>
      </div>
      <div class="dfoot">
        <button class="btn" @click="providerEditor = null">取消</button>
        <button class="primary" :disabled="providerEditor.saving" @click="saveProvider">保存上游</button>
      </div>
    </div>
  </div>

  <!-- 子弹窗：选择导入模型 -->
  <div v-if="importModal" class="modal-overlay" style="z-index:45" @click.self="importModal = null">
    <div class="modal-card" role="dialog" aria-label="选择导入模型">
      <div class="dhead">
        <h2>选择导入模型</h2>
        <button class="ico" aria-label="关闭" @click="importModal = null"><Icon name="close" :size="18" /></button>
      </div>
      <div class="body stack">
        <p class="info">{{ importModal.url }}</p>
        <div class="mcp-filter-bar">
          <input
            v-model="importModal.filter"
            type="search"
            class="input grow mcp-filter-input"
            autocomplete="off"
            placeholder="过滤模型 ID…"
            aria-label="过滤模型 ID"
          />
          <small>显示 {{ getFilteredImportModels().length }} / {{ importModal.list.length }}</small>
        </div>
        <div class="mcp-tool-list">
          <div class="between mcp-tool-head">
            <label class="tick">
              <input
                type="checkbox"
                :disabled="!getFilteredImportModels().length"
                :checked="isImportAllSelected()"
                :indeterminate.prop="isImportSomeSelected()"
                @change="toggleAllImportModels"
              />
              <b>
                {{
                  getFilteredImportModels().length === importModal.list.length
                    ? '全选模型'
                    : `全选当前筛选（${getFilteredImportModels().length}）`
                }}
              </b>
            </label>
            <small>已选 {{ importModal.selected.length }}</small>
          </div>
          <div v-if="!getFilteredImportModels().length" class="empty small" style="padding:18px 0">
            没有匹配的模型
          </div>
          <label v-for="id in getFilteredImportModels()" :key="id" class="tick tool-tick">
            <input v-model="importModal.selected" type="checkbox" :value="id" />
            <span>{{ id }}</span>
          </label>
        </div>
        <small>导入后请手动勾选已验证的图片、工具与思考能力。</small>
      </div>
      <div class="dfoot">
        <button class="btn" @click="importModal = null">取消</button>
        <button class="primary" @click="confirmImportModels">
          导入所选{{ importModal.selected.length ? `（${importModal.selected.length}）` : '' }}
        </button>
      </div>
    </div>
  </div>

  <!-- 子弹窗：助手编辑 -->
  <div v-if="agentEditor" class="modal-overlay" style="z-index:40" @click.self="agentEditor = null">
    <div class="modal-card wide" role="dialog" :aria-label="agentEditor.id ? '编辑助手' : '添加助手'">
      <div class="dhead">
        <h2>{{ agentEditor.id ? '编辑助手' : '添加助手' }}</h2>
        <button class="ico" aria-label="关闭" @click="agentEditor = null"><Icon name="close" :size="18" /></button>
      </div>
      <div class="body stack">
        <div v-if="agentEditor.id && agentBindingDesc(agentEditor.id)" class="notice warn">
          此助手正用于 {{ agentBindingDesc(agentEditor.id) }}。保存后将共享修改，已有对话保留原模型。
        </div>
        <div class="field">
          <label>助手名称</label>
          <input v-model="agentEditor.name" class="input" placeholder="例如：学习助手" />
        </div>
        <div class="field">
          <span>助手图标</span>
          <div class="iconPicker" role="radiogroup">
            <label v-for="([label], key) in agentIcons" :key="key" :title="label">
              <input v-model="agentEditor.icon" type="radio" :value="key" :aria-label="label" />
              <AgentFace :name="key" />
            </label>
          </div>
        </div>
        <div class="field">
          <label>提示词</label>
          <textarea v-model="agentEditor.prompt" class="input" rows="4" placeholder="描述助手的角色与回答方式…"></textarea>
        </div>
        <div class="field">
          <label>默认模型</label>
          <select v-model="agentEditor.modelKey" class="input">
            <option value="">请选择模型</option>
            <option v-for="m in allModels" :key="m.key" :value="m.key">
              {{ m.providerName }} · {{ m.modelId }}
            </option>
          </select>
        </div>
        <div class="field">
          <label>默认思考深度</label>
          <select v-model="agentEditor.reasoningEffort" class="input">
            <option v-for="opt in reasoningEffortOptions" :key="opt.value || 'default'" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
          <small>仅在模型开启「思考」且选择了非默认档位时传递给上游 Responses API。</small>
        </div>
        <div v-if="!allModels.length" class="notice warn">请先在「上游与模型」中添加可用模型。</div>
        <div class="pair">
          <div class="field">
            <label>网页工具策略</label>
            <select v-model="agentEditor.webPolicy" class="input">
              <option value="manual">手动确认</option>
              <option value="auto">自动执行</option>
            </select>
          </div>
          <div class="field">
            <label>脚本工具策略</label>
            <select v-model="agentEditor.siriPolicy" class="input">
              <option value="manual">手动确认</option>
              <option value="auto">自动执行</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label>资料空间工具权限</label>
          <select v-model="agentEditor.workspacePermission" class="input"><option value="off">关闭</option><option value="read">只读</option><option value="write">读写</option></select>
        </div>
        <TemplateEditor v-if="agentEditor.id" :key="agentEditor.id" :agent="agentEditor.id" />
        <div class="between section">
          <b>授权 MCP 工具</b>
          <input
            v-if="state.services.length"
            v-model="agentEditor.toolFilter"
            type="search"
            class="input mcp-filter-input"
            style="max-width:220px"
            autocomplete="off"
            placeholder="过滤工具名称…"
            aria-label="过滤授权工具"
          />
        </div>
        <div class="block">
          <div v-if="!state.services.length" class="info">尚未添加 MCP 服务。</div>
          <div v-for="s in state.services" :key="s.id">
            <div
              class="between mcp-card-head"
              role="button"
              tabindex="0"
              :aria-expanded="isAgentServiceExpanded(s)"
              @click="toggleAgentServiceExpand(s.id)"
              @keydown.enter.prevent="toggleAgentServiceExpand(s.id)"
              @keydown.space.prevent="toggleAgentServiceExpand(s.id)"
            >
              <div class="row wrap">
                <Icon
                  name="right"
                  :size="16"
                  class="mcp-chevron"
                  :class="{ 'is-open': isAgentServiceExpanded(s) }"
                />
                <b>{{ s.name }}</b>
                <span v-if="!s.enabled" class="chip">已停用</span>
              </div>
              <small>
                已授权 {{ getAgentSelectedEnabledCount(s) }} / {{ getAgentEnabledTools(s).length }}
              </small>
            </div>

            <div v-if="isAgentServiceExpanded(s)" class="mcp-panel-body stack">
              <div v-if="getAgentVisibleTools(s).length" class="mcp-tool-list">
                <div class="between mcp-tool-head">
                  <label class="tick">
                    <input
                      type="checkbox"
                      :checked="isServiceAllSelected(s)"
                      @change="toggleServiceAllTools(s)"
                    />
                    <b>
                      {{
                        getAgentVisibleTools(s).length === getAgentEnabledTools(s).length
                          ? '全选授权'
                          : `全选当前筛选（${getAgentVisibleTools(s).length}）`
                      }}
                    </b>
                  </label>
                  <small>
                    显示 {{ getAgentVisibleTools(s).length }} / {{ getAgentEnabledTools(s).length }}
                  </small>
                </div>
                <label v-for="t in getAgentVisibleTools(s)" :key="t.id" class="tick tool-tick">
                  <input v-model="agentEditor.allowedToolIds" type="checkbox" :value="t.id" />
                  <span class="tool-tick-text">
                    <span>{{ t.toolName }}</span>
                    <small v-if="t.description">{{ t.description }}</small>
                  </span>
                </label>
              </div>
              <small v-else-if="!s.tools.length">请在 MCP 设置中探测工具。</small>
              <small v-else-if="!getAgentEnabledTools(s).length">当前服务暂无可用工具（均已禁用）。</small>
              <small v-else>没有匹配的工具</small>
            </div>
          </div>
        </div>
        <span v-if="agentEditor.error" class="error" role="alert">{{ agentEditor.error }}</span>
      </div>
      <div class="dfoot">
        <button class="btn" @click="agentEditor = null">取消</button>
        <button class="primary" :disabled="agentEditor.saving" @click="saveAgent">保存助手</button>
      </div>
    </div>
  </div>

  <!-- 子弹窗：MCP 服务编辑 -->
  <div v-if="mcpEditor" class="modal-overlay" style="z-index:40" @click.self="mcpEditor = null">
    <div class="modal-card wide" role="dialog" :aria-label="mcpEditor.id ? '编辑 MCP 服务' : '添加 MCP 服务'">
      <div class="dhead">
        <h2>{{ mcpEditor.id ? '编辑 MCP 服务' : '添加 MCP 服务' }}</h2>
        <button class="ico" aria-label="关闭" @click="mcpEditor = null"><Icon name="close" :size="18" /></button>
      </div>
      <div class="body stack">
        <div class="field">
          <label>服务名称</label>
          <input v-model="mcpEditor.name" class="input" placeholder="例如：工作日程" />
        </div>
        <div class="field">
          <label>连接方式</label>
          <select v-model="mcpEditor.kind" class="input">
            <option value="http">Streamable HTTP</option>
            <option value="stdio">本机 stdio</option>
          </select>
        </div>
        <template v-if="mcpEditor.kind === 'http'">
          <div class="field">
            <label>完整 MCP 端点</label>
            <input v-model="mcpEditor.endpoint" class="input" placeholder="https://example.com/mcp" />
            <small>直接使用完整地址，不拼接模型服务路径。</small>
          </div>
          <div class="field">
            <label>认证信息（可选）</label>
            <div class="secret-wrap">
              <input
                v-model="mcpEditor.auth"
                type="text"
                name="litechat_mcp_auth"
                class="input"
                :class="{ 'secret-mask': !mcpEditor.showAuth && mcpEditor.auth }"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                :placeholder="mcpEditor.loadingAuth ? '正在加载…' : 'Bearer …（留空保存即清空）'"
                @input="mcpEditor.authLoaded = true"
              />
              <button
                type="button"
                class="ico secret-toggle"
                :disabled="mcpEditor.loadingAuth || (!mcpEditor.auth && !mcpEditor.hasAuth)"
                :title="mcpEditor.showAuth ? '隐藏认证信息' : '显示认证信息'"
                :aria-label="mcpEditor.showAuth ? '隐藏认证信息' : '显示认证信息'"
                @click="toggleMcpSecret('auth')"
              >
                <Icon :name="mcpEditor.showAuth ? 'eyeOff' : 'eye'" :size="18" />
              </button>
            </div>
          </div>
        </template>
        <template v-else>
          <div class="field">
            <label>可执行程序</label>
            <input v-model="mcpEditor.cmd" class="input" placeholder="node" />
          </div>
          <div class="field">
            <label>启动参数（每行一个）</label>
            <textarea v-model="mcpEditor.argsText" class="input" rows="3" placeholder="server.js"></textarea>
          </div>
          <div class="field">
            <label>环境变量（每行 KEY=VALUE）</label>
            <div class="secret-wrap is-area">
              <textarea
                v-model="mcpEditor.envText"
                name="litechat_mcp_env"
                class="input"
                :class="{ 'secret-mask': !mcpEditor.showEnv && mcpEditor.envText }"
                rows="2"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                :placeholder="mcpEditor.loadingEnv ? '正在加载…' : '仅填写必要变量（留空保存即清空）'"
                @input="mcpEditor.envLoaded = true"
              ></textarea>
              <button
                type="button"
                class="ico secret-toggle"
                :disabled="mcpEditor.loadingEnv || (!mcpEditor.envText && !mcpEditor.hasEnv)"
                :title="mcpEditor.showEnv ? '隐藏环境变量' : '显示环境变量'"
                :aria-label="mcpEditor.showEnv ? '隐藏环境变量' : '显示环境变量'"
                @click="toggleMcpSecret('env')"
              >
                <Icon :name="mcpEditor.showEnv ? 'eyeOff' : 'eye'" :size="18" />
              </button>
            </div>
          </div>
          <div class="notice warn">本机服务可使用服务器权限运行程序，请仅配置可信程序和独立参数。</div>
        </template>
        <label class="tick"><input v-model="mcpEditor.enabled" type="checkbox" />启用服务</label>
        <div class="between wrap">
          <b>连接检查与工具探测</b>
          <div class="actions">
            <button
              type="button"
              class="btn"
              :disabled="mcpEditor.testing || mcpEditor.discovering"
              @click="testMcpDraft"
            >
              {{ mcpEditor.testing ? '测试中…' : '测试连接' }}
            </button>
            <button
              type="button"
              class="btn"
              :disabled="mcpEditor.testing || mcpEditor.discovering"
              @click="discoverMcpDraft"
            >
              {{ mcpEditor.discovering ? '探测中…' : '探测工具' }}
            </button>
          </div>
        </div>
        <div v-if="mcpEditor.testStatus" class="notice" :class="mcpEditor.testStatus.ok ? '' : 'warn'">
          {{ mcpEditor.testStatus.message }}
        </div>
        <template v-if="mcpEditor.discoveredTools.length">
          <div class="mcp-filter-bar">
            <input
              v-model="mcpEditor.toolFilter"
              type="search"
              class="input grow mcp-filter-input"
              autocomplete="off"
              placeholder="快速过滤探测到的工具…"
              aria-label="快速过滤探测到的工具"
            />
            <small>显示 {{ getFilteredDraftTools().length }} / {{ mcpEditor.discoveredTools.length }}</small>
          </div>
          <div class="tool-preview-list">
            <div v-if="!getFilteredDraftTools().length" class="small muted">没有匹配的工具</div>
            <div v-for="t in getFilteredDraftTools()" :key="t.name" class="tool-preview-item">
              <b>{{ t.name }}</b>
              <small v-if="t.description">{{ t.description }}</small>
            </div>
          </div>
        </template>
        <span v-if="mcpEditor.error" class="error" role="alert">{{ mcpEditor.error }}</span>
      </div>
      <div class="dfoot">
        <button class="btn" @click="mcpEditor = null">取消</button>
        <button class="primary" :disabled="mcpEditor.saving" @click="saveMcp">保存服务</button>
      </div>
    </div>
  </div>

  <!-- 子弹窗：MCP 测试结果 -->
  <div v-if="mcpTestResult" class="modal-overlay" style="z-index:45" @click.self="mcpTestResult = null">
    <div class="modal-card" role="dialog" aria-label="测试连接">
      <div class="dhead">
        <h2>测试连接</h2>
        <button class="ico" aria-label="关闭" @click="mcpTestResult = null"><Icon name="close" :size="18" /></button>
      </div>
      <div class="body stack">
        <div class="row"><AgentFace name="tools" /><b>{{ mcpTestResult.name }}</b></div>
        <div class="notice" :class="mcpTestResult.ok ? '' : 'warn'">{{ mcpTestResult.message }}</div>
      </div>
    </div>
  </div>

  <!-- 子弹窗：快捷指令配置指南 -->
  <div v-if="shortcutGuideOpen" class="modal-overlay" style="z-index:45" @click.self="shortcutGuideOpen = false">
    <div class="modal-card wide" role="dialog" aria-label="快捷指令配置指南">
      <div class="dhead">
        <h2>快捷指令配置指南</h2>
        <button class="ico" aria-label="关闭" @click="shortcutGuideOpen = false"><Icon name="close" :size="18" /></button>
      </div>
      <div class="body stack">
        <ol class="guide">
          <li>生成 UUID，保存为本次会话的 <b>session_id</b>。</li>
          <li>循环听写。用户结束则退出，否则发送本轮文本（<b>request_id</b> 为可选，建议网络重试时复用同一值以防重复执行）。</li>
          <li>用「获取 URL 内容」向服务地址发送 POST 请求，请求体类型为 JSON。</li>
          <li>朗读返回的 UTF-8 纯文本，继续听写。遇到确认询问时，使用同一会话自然回答。</li>
        </ol>
        <div class="codeBox">
          <div class="between">
            <span>POST 接口地址</span>
            <button @click="copyValue(shortcutEndpointUrl)"><Icon name="copy" :size="16" />复制地址</button>
          </div>
          <pre>{{ shortcutEndpointUrl }}</pre>
        </div>
        <div v-if="!scriptTokenValue && !scriptTokenLoading" class="notice warn between wrap">
          <span>尚未生成可显示的脚本 Token（内网直连可省略 Authorization 请求头）。</span>
          <button
            type="button"
            class="link"
            @click="shortcutGuideOpen = false; state.settingsTab = 'security'"
          >
            前往访问安全
          </button>
        </div>
        <div class="between wrap">
          <b>命令行真实对话示例</b>
          <button type="button" class="link" @click="refreshShortcutIds">重新生成示例 ID</button>
        </div>
        <div class="codeBox">
          <div class="between">
            <span>Windows PowerShell</span>
            <button @click="copyValue(shortcutPsExample)"><Icon name="copy" :size="16" />复制命令</button>
          </div>
          <pre>{{ shortcutPsExample }}</pre>
        </div>
        <div class="codeBox">
          <div class="between">
            <span>Linux Bash (curl)</span>
            <button @click="copyValue(shortcutBashExample)"><Icon name="copy" :size="16" />复制命令</button>
          </div>
          <pre>{{ shortcutBashExample }}</pre>
        </div>
        <p class="info">
          非内网直连时，使用请求头 <code>Authorization: Bearer &lt;脚本 Token&gt;</code>。切勿把 Token 放入 URL。
          <template v-if="shortcutIsHttps">正式环境信任 HTTPS 证书后，Bash 命令可去掉 <code>-k</code>、PowerShell 可删去证书回调行。</template>
        </p>
        <div class="codeBox">
          <div class="between">
            <span>请求正文</span>
            <button @click="copyValue(shortcutExampleJson)"><Icon name="copy" :size="16" />复制示例</button>
          </div>
          <pre>{{ shortcutExampleJson }}</pre>
        </div>
        <small>遇到网络或应用错误时，请勿将错误文本作为下一条口述发送。</small>
      </div>
    </div>
  </div>
</template>

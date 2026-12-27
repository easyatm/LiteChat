import { reactive, computed } from 'vue';
import { apiRequest, setCsrfToken, setUnauthorizedHandler } from './api.js';
import { showConfirm } from './dialog.js';
import { LiteChatSocket } from './ws.js';

// 全局响应式状态管理（单一数据源）

function resolveInitialTheme() {
  try {
    const saved = localStorage.getItem('litechat_theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // 忽略存储不可用
  }
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export const state = reactive({
  initialized: false,
  serverUnreachable: false,
  authenticated: false,
  trustedLan: false,
  accessMode: '内网直连',
  passwordInitialized: false,
  tokenConfigured: false,
  tokenCreatedAt: null,
  isHttps: false,
  canRevealInExplorer: false,

  theme: resolveInitialTheme(),
  online: navigator.onLine,
  wsConnected: false,
  wsDisconnected: false,

  // 布局状态
  sidebarCollapsed: false,
  drawerOpen: false,
  sourceFilter: 'web', // 'projects' | 'web' | 'siri'

  // 全页资料空间状态
  libraryOpen: false,
  projects: [],
  project: null,
  projectDialog: null,
  fileRequest: null,
  spaceEvent: null,
  mcpLogEvent: null,
  openProjectSettingsId: '',
  watchedSpace: '',
  dirtyPaths: [],
  templateVersion: '',
  directory: '',
  libraryScopeConvId: '', // '' 表示全局，非空表示仅此对话
  libraryTargetFileId: '',
  libraryReading: false,

  // 弹窗状态
  settingsOpen: false,
  settingsTab: 'models', // models | agents | siri | mcp | security
  searchOpen: false,
  aboutOpen: false,
  confirmDialog: null, // { title, message, confirmText, danger, onConfirm }
  draftPreview: null, // 仅未发送草稿附件使用

  // 配置数据
  providers: [],
  agents: [],
  services: [],
  bindings: {
    webDefaultAgentId: '',
    siriAgentId: '',
    auxProviderId: '',
    auxModelId: '',
  },

  // 会话与消息
  chats: [],
  activeChatId: '',
  activeChat: null,
  messages: [],
  busyMap: {}, // conversationId -> boolean

  // 新会话或当前选中的助手/模型/思考深度
  selectedAgentId: '',
  selectedProviderId: '',
  selectedModelId: '',
  selectedReasoningEffort: '',

  // 每个会话独立保存草稿文本与未发送附件
  draftText: '',
  draftAttachments: [], // Array<{ id, name, mimeType, sizeBytes, isImage }>
  draftsMap: {}, // convId | 'start' -> { text, attachments }

  // 移动端点击展开的消息用量 ID
  expandedUsageMsgId: '',

  // Toast 提示
  toastText: '',
});

let toastTimer = null;
let socket = null;

export function showToast(text) {
  state.toastText = String(text || '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toastText = '';
  }, 3000);
}

export function toggleTheme() {
  state.theme = state.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem('litechat_theme', state.theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  }
}

export const allModels = computed(() =>
  state.providers.flatMap((p) =>
    p.models.map((m) => ({
      ...m,
      providerName: p.name,
      providerBaseUrl: p.baseUrl,
      key: `${p.id}::${m.modelId}`,
    })),
  ),
);

export const selectedAgent = computed(() => {
  const id = state.activeChat ? state.activeChat.agentId : state.selectedAgentId;
  return state.agents.find((a) => a.id === id) || null;
});

export const currentModel = computed(() => {
  const pId = state.activeChat ? state.activeChat.providerId : state.selectedProviderId;
  const mId = state.activeChat ? state.activeChat.modelId : state.selectedModelId;
  return allModels.value.find((m) => m.providerId === pId && m.modelId === mId) || null;
});

export const isActiveReadOnly = computed(() => {
  if (!state.activeChat) return false;
  return state.activeChat.readOnly || state.activeChat.source === 'siri' || !state.activeChat.agentId;
});

export const isActiveBusy = computed(() => {
  if (!state.activeChatId) return false;
  return Boolean(state.busyMap[state.activeChatId]);
});

export const activePendingToolCall = computed(() => {
  for (const msg of state.messages) {
    const tc = (msg.toolCalls || []).find((c) => c.state === 'pending');
    if (tc) return tc;
  }
  return null;
});

export function getModelLabel(providerId, modelId) {
  const found = allModels.value.find((m) => m.providerId === providerId && m.modelId === modelId);
  if (found) return `${found.providerName} · ${found.modelId}`;
  return modelId || '模型不可用';
}

export function getAgentAuthorizedTools(agent) {
  if (!agent) return [];
  const allowSet = new Set(agent.allowedToolIds || []);
  const out = [];
  const levels = ['off','read','write'];
  const level = Math.min(levels.indexOf(agent.workspacePermission), levels.indexOf(state.project?.permission || 'write'));
  if (!isActiveReadOnly.value && level > 0) {
    const names = ['list','search','read','history'];
    if (level === 2) names.push('mkdir','write','edit','move','delete');
    for (const name of names) out.push({ id:`workspace_${name}`, toolName:`workspace_${name}`, serviceName:'资料空间' });
  }
  for (const s of state.services) {
    if (!s.enabled) continue;
    for (const t of s.tools || []) {
      if (t.enabled !== false && allowSet.has(t.id)) {
        out.push({ ...t, serviceName: s.name });
      }
    }
  }
  return out;
}

export function openConfirm({ title, message, confirmText = '确认', danger = false, onConfirm }) {
  return showConfirm(message, {
    title,
    confirmText,
    cancelText: '取消',
    defaultIndex: danger ? 1 : 0,
    danger,
  }).then((ok) => {
    if (ok) onConfirm?.();
    return ok;
  });
}

export function closeConfirm() {
  state.confirmDialog = null;
}

// ===== 全局 Hash 路由（#） =====
let syncingHash = false;

export function buildCurrentHash() {
  if (state.settingsOpen) {
    return `#/settings/${encodeURIComponent(state.settingsTab || 'models')}`;
  }
  if (state.project) {
    if (state.activeChatId) {
      return `#/project/${encodeURIComponent(state.project.id)}/chat/${encodeURIComponent(state.activeChatId)}`;
    }
    return `#/project/${encodeURIComponent(state.project.id)}`;
  }
  if (state.libraryOpen) {
    return state.libraryScopeConvId
      ? `#/library/${encodeURIComponent(state.libraryScopeConvId)}`
      : '#/library';
  }
  if (state.activeChatId) {
    return `#/chat/${encodeURIComponent(state.activeChatId)}`;
  }
  if (state.sourceFilter === 'projects') return '#/projects';
  if (state.sourceFilter === 'siri') return '#/siri';
  return '#/chat';
}

export function syncHash(replace = true) {
  // 初始化完成前禁止改写 URL Hash，防止刷新时覆盖原项目路由
  if (!state.authenticated || !state.initialized) return;
  const next = buildCurrentHash();
  if (location.hash === next) return;
  syncingHash = true;
  try {
    if (replace) history.replaceState(null, '', `${location.pathname}${location.search}${next}`);
    else history.pushState(null, '', `${location.pathname}${location.search}${next}`);
  } finally {
    syncingHash = false;
  }
}

export function parseHash(raw = location.hash) {
  const clean = String(raw || '').replace(/^#\/?/, '').trim();
  if (!clean) return { type: 'chat', chatId: '' };
  const parts = clean.split('/').map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  if (parts[0] === 'project' && parts[1]) {
    const chatId = parts[2] === 'chat' && parts[3] ? parts[3] : '';
    return { type: 'project', projectId: parts[1], chatId };
  }
  if (parts[0] === 'settings') {
    return { type: 'settings', tab: parts[1] || 'models' };
  }
  if (parts[0] === 'library') {
    return { type: 'library', convId: parts[1] || '' };
  }
  if (parts[0] === 'projects') {
    return { type: 'projects' };
  }
  if (parts[0] === 'siri') {
    return { type: 'siri' };
  }
  if (parts[0] === 'chat') {
    return { type: 'chat', chatId: parts[1] || '' };
  }
  return { type: 'chat', chatId: '' };
}

export async function applyHashRoute(raw = location.hash) {
  if (syncingHash || !state.authenticated) return;
  const route = parseHash(raw);
  if (route.type === 'settings') {
    state.settingsTab = route.tab || 'models';
    state.settingsOpen = true;
    return;
  }
  state.settingsOpen = false;
  if (route.type === 'project') {
    const target = state.projects.find((p) => p.id === route.projectId);
    if (target) {
      if (state.project?.id !== target.id) {
        await switchProject(target, route.chatId);
      } else if (route.chatId && state.activeChatId !== route.chatId) {
        await openConversation(route.chatId);
      }
      return;
    }
  }
  if (route.type === 'library') {
    if (state.project) await switchProject(null);
    state.libraryScopeConvId = route.convId || '';
    state.libraryOpen = true;
    state.drawerOpen = false;
    syncHash(true);
    return;
  }
  state.libraryOpen = false;
  if (state.project) await switchProject(null);
  if (route.type === 'projects') {
    state.sourceFilter = 'projects';
    syncHash(true);
    return;
  }
  if (route.type === 'siri') {
    state.sourceFilter = 'siri';
    syncHash(true);
    return;
  }
  if (route.chatId) {
    if (state.chats.some((c) => c.id === route.chatId)) {
      await openConversation(route.chatId);
      return;
    }
  }
  state.sourceFilter = 'web';
  syncHash(true);
}

function draftKey(id) { return id || state.project?.id || 'start'; }

function saveCurrentDraft() {
  const key = draftKey(state.activeChatId);
  state.draftsMap[key] = {
    text: state.draftText,
    attachments: [...state.draftAttachments],
    directory: state.directory,
  };
}

function restoreDraft(convId) {
  const key = draftKey(convId);
  const saved = state.draftsMap[key];
  state.directory = saved?.directory || '';
  state.templateVersion = '';
  state.draftText = saved?.text || '';
  state.draftAttachments = saved?.attachments ? [...saved.attachments] : [];
}

function syncNewChatSelection() {
  if (state.activeChatId) return;
  const defId = state.bindings.webDefaultAgentId;
  const defAgent = state.agents.find((a) => a.id === defId) || null;
  if (defAgent) {
    state.selectedAgentId = defAgent.id;
    state.selectedProviderId = defAgent.providerId;
    state.selectedModelId = defAgent.modelId;
    state.selectedReasoningEffort = defAgent.reasoningEffort || '';
  } else if (state.selectedAgentId) {
    const existing = state.agents.find((a) => a.id === state.selectedAgentId);
    if (!existing) {
      state.selectedAgentId = '';
      state.selectedProviderId = '';
      state.selectedModelId = '';
      state.selectedReasoningEffort = '';
    }
  }
}

function handleWsEvent(event, data) {
  if (event === 'workspace.changed') {
    if (state.watchedSpace === data.space) state.spaceEvent = data;
    return;
  }
  if (event === 'project.mcp.log') {
    if (state.watchedSpace === data.projectId) state.mcpLogEvent = data;
    return;
  }
  if (event === 'project.mcp.cleared') {
    if (state.watchedSpace === data.projectId) state.mcpLogEvent = { projectId: data.projectId, cleared: true, at: Date.now() };
    return;
  }
  if (event === 'ws.unauthorized') {
    state.authenticated = false;
    state.wsConnected = false;
    return;
  }
  if (event === 'ws.ready') {
    state.wsConnected = true;
    if (state.watchedSpace) watchSpace(state.watchedSpace);
    if (state.activeChatId) {
      socket?.send('chat.resume', { conversationId: state.activeChatId });
    }
    return;
  }
  if (event === 'chat.sync') {
    if (data.conversation && data.conversation.id === state.activeChatId) {
      state.activeChat = data.conversation;
      state.messages = data.messages || [];
      state.busyMap[state.activeChatId] = Boolean(data.busy);
    }
    return;
  }
  if (event === 'chat.started') {
    const conv = data.conversation;
    if (!conv || (conv.projectId || '') !== (state.project?.id || '')) return;
    state.busyMap[conv.id] = true;
    // 更新或插入会话列表
    const idx = state.chats.findIndex((c) => c.id === conv.id);
    if (idx >= 0) {
      state.chats[idx] = { ...state.chats[idx], ...conv };
      const [moved] = state.chats.splice(idx, 1);
      state.chats.unshift(moved);
    } else {
      state.chats.unshift({ ...conv, fileCount: data.userMessage?.files?.length || 0 });
    }

    // 如果是在新会话上发起的发送，切换到新建会话
    if (!state.activeChatId && conv.source === 'web') {
      state.activeChatId = conv.id;
      state.activeChat = conv;
      state.sourceFilter = 'web';
      state.messages = [];
      delete state.draftsMap[draftKey('')];
    }

    if (state.activeChatId === conv.id) {
      if (data.userMessage && !state.messages.some((m) => m.id === data.userMessage.id)) {
        state.messages.push(data.userMessage);
      }
      if (data.replacedMessageId) {
        state.messages = state.messages.filter((m) => m.id !== data.replacedMessageId);
      }
      if (data.assistantMessage && !state.messages.some((m) => m.id === data.assistantMessage.id)) {
        state.messages.push(data.assistantMessage);
      }
      // 更新会话文件数
      if (data.userMessage?.files?.length) {
        const cItem = state.chats.find((c) => c.id === conv.id);
        if (cItem) cItem.fileCount = (cItem.fileCount || 0) + data.userMessage.files.length;
      }
    }
    return;
  }
  if (event === 'chat.delta') {
    if (data.conversationId !== state.activeChatId) return;
    const msg = state.messages.find((m) => m.id === data.messageId);
    if (msg) {
      msg.text = `${msg.text || ''}${data.delta || ''}`;
    }
    return;
  }
  if (event === 'tool.pending') {
    state.busyMap[data.conversationId] = false;
    if (data.conversationId === state.activeChatId) {
      const msg = state.messages.find((m) => m.id === data.messageId);
      if (msg) {
        msg.status = 'pending_confirm';
        if (data.text) msg.text = data.text;
        if (data.usage !== undefined) msg.usage = data.usage;
        if (data.durationMs !== undefined) msg.durationMs = data.durationMs;
        msg.toolCalls = msg.toolCalls || [];
        if (data.toolCall && !msg.toolCalls.some((t) => t.id === data.toolCall.id)) {
          msg.toolCalls.push(data.toolCall);
        }
      }
    }
    return;
  }
  if (event === 'tool.result') {
    if (data.conversationId === state.activeChatId && data.toolCall) {
      let found = false;
      for (const msg of state.messages) {
        const idx = (msg.toolCalls || []).findIndex((t) => t.id === data.toolCall.id);
        if (idx >= 0) {
          msg.toolCalls[idx] = { ...msg.toolCalls[idx], ...data.toolCall };
          found = true;
          break;
        }
      }
      // 自动授权的工具调用没有先触发 tool.pending，首次收到 tool.result 时直接插入对应助手消息
      if (!found && data.messageId) {
        const targetMsg = state.messages.find((m) => m.id === data.messageId);
        if (targetMsg) {
          targetMsg.toolCalls = targetMsg.toolCalls || [];
          targetMsg.toolCalls.push(data.toolCall);
        }
      }
    }
    return;
  }
  if (event === 'chat.completed' || event === 'chat.stopped' || event === 'chat.error') {
    if (data.conversationId) {
      state.busyMap[data.conversationId] = false;
    }
    if (data.conversationId === state.activeChatId && data.messageId) {
      const msg = state.messages.find((m) => m.id === data.messageId);
      if (msg) {
        if (typeof data.text === 'string' && data.text) msg.text = data.text;
        msg.status =
          data.status ||
          (event === 'chat.stopped' ? 'stopped' : event === 'chat.error' ? 'error' : 'completed');
        msg.statusText = data.statusText || (event === 'chat.error' ? data.error || '' : '');
        if (data.usage !== undefined) msg.usage = data.usage;
        if (data.durationMs !== undefined) msg.durationMs = data.durationMs;
      }
    } else if (event === 'chat.error' && data.error) {
      showToast(data.error);
    }
  }
}

export function ensureSocket() {
  if (!socket) {
    socket = new LiteChatSocket({
      onEvent: handleWsEvent,
      onStatus: (connected) => {
        state.wsConnected = connected;
        if (connected) state.wsDisconnected = false;
        else if (state.authenticated) state.wsDisconnected = true;
      },
    });
  }
  socket.connect();
}

export function disconnectSocket() {
  socket?.disconnect();
  state.wsConnected = false;
}

export async function bootstrapApp() {
  setUnauthorizedHandler(() => {
    state.authenticated = false;
    state.accessMode = '未登录';
    disconnectSocket();
  });

  try {
    state.serverUnreachable = false;
    const auth = await apiRequest('/api/auth/status');
    state.authenticated = auth.authenticated;
    state.trustedLan = auth.trustedLan;
    state.accessMode = auth.accessMode;
    state.passwordInitialized = auth.passwordInitialized;
    state.tokenConfigured = auth.tokenConfigured;
    state.isHttps = auth.isHttps;
    state.canRevealInExplorer = Boolean(auth.canRevealInExplorer);
    setCsrfToken(auth.csrfToken);

    if (auth.authenticated) {
      await loadWorkspaceData();
      ensureSocket();
    }
  } catch (err) {
    state.serverUnreachable = true;
    showToast(err.message || '连接服务失败');
  } finally {
    state.initialized = true;
    if (state.authenticated) syncHash(true);
  }
}

let previousChat = '';
let previousFilter = 'web';
export function watchSpace(space) {
  state.watchedSpace = space;
  if (state.wsConnected) socket?.send('workspace.watch', { space });
}

export async function switchProject(project, chatId = '') {
  const result = await apiRequest(project ? `/api/chats?project_id=${project.id}` : '/api/chats');
  saveCurrentDraft();
  if (!state.project) {
    previousChat = state.activeChatId;
    previousFilter = state.sourceFilter;
  }
  if (state.project) localStorage.setItem(`litechat_chat:${state.project.id}`, state.activeChatId);
  state.project = project;
  state.libraryOpen = state.searchOpen = state.drawerOpen = false;
  state.fileRequest = null;
  state.chats = result.chats;
  state.activeChatId = '';
  state.activeChat = null;
  state.messages = [];
  restoreDraft('');
  syncNewChatSelection();
  const target = chatId || (project ? localStorage.getItem(`litechat_chat:${project.id}`) : previousChat);
  if (state.chats.some(chat => chat.id === target)) await openConversation(target);
  if (!project) state.sourceFilter = previousFilter;
  syncHash(true);
}

export async function loadWorkspaceData() {
  const [settingsRes, chatsRes, projectRes] = await Promise.all([
    apiRequest('/api/settings/bootstrap'),
    apiRequest('/api/chats'),
    apiRequest('/api/projects'),
  ]);
  state.projects = projectRes.projects;
  state.providers = settingsRes.providers || [];
  state.agents = settingsRes.agents || [];
  state.services = settingsRes.services || [];
  state.bindings = settingsRes.bindings || {
    webDefaultAgentId: '',
    siriAgentId: '',
    auxProviderId: '',
    auxModelId: '',
  };
  state.passwordInitialized = Boolean(settingsRes.security?.passwordInitialized);
  state.tokenConfigured = Boolean(settingsRes.security?.tokenConfigured);
  state.tokenCreatedAt = settingsRes.security?.tokenCreatedAt || null;
  state.chats = chatsRes.chats || [];
  await applyHashRoute(location.hash);
  syncHash(true);

  // 如果当前打开的会话关联助手被删除，同步更新状态
  if (state.activeChatId) {
    const latest = state.chats.find((c) => c.id === state.activeChatId);
    if (latest) {
      state.activeChat = latest;
    }
  } else {
    syncNewChatSelection();
  }
}

export async function refreshSettings() {
  const settingsRes = await apiRequest('/api/settings/bootstrap');
  state.providers = settingsRes.providers || [];
  state.agents = settingsRes.agents || [];
  state.services = settingsRes.services || [];
  state.bindings = settingsRes.bindings;
  state.passwordInitialized = Boolean(settingsRes.security?.passwordInitialized);
  state.tokenConfigured = Boolean(settingsRes.security?.tokenConfigured);
  state.tokenCreatedAt = settingsRes.security?.tokenCreatedAt || null;
  const chatsRes = await apiRequest(state.project ? `/api/chats?project_id=${state.project.id}` : '/api/chats');
  state.chats = chatsRes.chats || [];
  if (state.activeChatId) {
    const refreshed = await apiRequest(`/api/chats/${state.activeChatId}`).catch(() => null);
    if (refreshed) {
      state.activeChat = refreshed.conversation;
      state.messages = refreshed.messages;
      state.busyMap[state.activeChatId] = Boolean(refreshed.busy);
    }
  } else {
    syncNewChatSelection();
  }
}

export function startNewChat() {
  saveCurrentDraft();
  state.activeChatId = '';
  state.activeChat = null;
  state.messages = [];
  state.expandedUsageMsgId = '';
  state.sourceFilter = 'web';
  state.drawerOpen = false;
  syncNewChatSelection();
  restoreDraft('');
  syncHash(true);
}

export async function openConversation(conversationId) {
  saveCurrentDraft();
  state.expandedUsageMsgId = '';
  state.drawerOpen = false;
  try {
    const res = await apiRequest(`/api/chats/${conversationId}`);
    if ((res.conversation.projectId || '') !== (state.project?.id || '')) {
      const target = state.projects.find(project => project.id === res.conversation.projectId);
      if (target && !state.project) return switchProject(target, conversationId);
      return;
    }
    state.activeChatId = res.conversation.id;
    state.activeChat = res.conversation;
    state.messages = res.messages || [];
    state.busyMap[res.conversation.id] = Boolean(res.busy);
    state.sourceFilter = res.conversation.source;
    state.selectedAgentId = res.conversation.agentId || '';
    state.selectedProviderId = res.conversation.providerId;
    state.selectedModelId = res.conversation.modelId;
    state.selectedReasoningEffort = res.conversation.reasoningEffort || '';
    restoreDraft(res.conversation.id);
    syncHash(true);
  } catch (err) {
    showToast(err.message || '打开对话失败');
  }
}

export function sendWsMessage(text) {
  if (!state.online) {
    showToast('当前离线，消息不会自动提交');
    return false;
  }
  const agent = selectedAgent.value;
  if (!agent) {
    showToast('请先选择或添加助手');
    return false;
  }
  const model = currentModel.value;
  if (!model) {
    showToast('请先选择可用模型');
    return false;
  }
  const cleanText = String(text || '').trim();
  const draftIds = state.draftAttachments.filter(file => !file.version).map(file => file.id);
  const references = state.draftAttachments.filter(file => file.version).map(({ id, version }) => ({ id, version }));
  if (!cleanText && !state.draftAttachments.length) {
    showToast('请输入消息或添加附件');
    return false;
  }
  if (!model.supportsVision && state.draftAttachments.some((a) => a.isImage)) {
    showToast('当前模型不支持图片，请先切换模型');
    return false;
  }
  const ok = socket?.send('chat.send', {
    projectId: state.project?.id,
    references,
    directory: state.directory,
    templateVersion: state.templateVersion,
    conversationId: state.activeChatId || '',
    agentId: agent.id,
    providerId: model.providerId,
    modelId: model.modelId,
    reasoningEffort: model.supportsReasoning !== false ? state.selectedReasoningEffort : '',
    text: cleanText,
    draftIds,
  });
  if (!ok) {
    showToast('连接尚未就绪，请稍后重试');
    return false;
  }
  state.draftText = '';
  state.draftAttachments = [];
  delete state.draftsMap[draftKey(state.activeChatId)];
  return true;
}

export function stopGeneration() {
  if (!state.activeChatId) return;
  socket?.send('chat.stop', { conversationId: state.activeChatId });
}

export function regenerateLastReply() {
  if (!state.activeChatId || isActiveBusy.value || isActiveReadOnly.value) return;
  const ok = socket?.send('chat.regenerate', { conversationId: state.activeChatId });
  if (!ok) showToast('连接尚未就绪，请稍后重试');
}

export function confirmToolCall(toolCallId, approve) {
  if (!state.activeChatId) return;
  const tool = activePendingToolCall.value;
  if (approve && tool?.toolName?.startsWith('workspace_') && state.dirtyPaths.some(name => name === tool.args?.path || name.startsWith(tool.args?.path + '/'))) {
    showToast('请先保存或放弃该文件的本地修改，再重新核对确认');
    return;
  }
  if (!state.online) {
    showToast('离线时不能提交工具确认');
    return;
  }
  const ok = socket?.send('tool.confirm', {
    conversationId: state.activeChatId,
    toolCallId,
    approve,
  });
  if (!ok) showToast('连接尚未就绪，请稍后重试');
}

export function openLibrary({ conversationId = '', fileId = '', version, path, proposal } = {}) {
  state.fileRequest = { fileId, version, path, proposal };
  if (state.project) return;
  state.libraryScopeConvId = conversationId;
  state.libraryTargetFileId = fileId;
  state.libraryReading = Boolean(fileId);
  state.libraryOpen = true;
  state.drawerOpen = false;
  syncHash(true);
}

export function closeLibrary() {
  state.libraryOpen = false;
  syncHash(true);
}

window.addEventListener('hashchange', () => {
  applyHashRoute(location.hash).catch(() => {});
});

// 监听网络在线/离线变化
window.addEventListener('online', () => {
  state.online = true;
  if (state.authenticated) {
    ensureSocket();
    showToast('已恢复连接，未自动重发消息');
  }
});
window.addEventListener('offline', () => {
  state.online = false;
  showToast('已离线，消息与工具确认不会自动提交');
});

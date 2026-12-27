<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AgentFace from './AgentFace.vue';
import Icon from './Icon.vue';
import PopMenu from './PopMenu.vue';
import ToolCallCard from './ToolCallCard.vue';
import { apiRequest } from '../lib/api.js';
import {
  copyToClipboard,
  formatDuration,
  formatFileSize,
  formatTokenCount,
  policyLabels,
  reasoningEffortLabels,
  reasoningEffortOptions,
} from '../lib/format.js';
import { splitAssistantReply } from '../lib/toolCalls.js';
import { parseMarkdownBlocks } from '../lib/markdown.js';
import {
  activePendingToolCall,
  allModels,
  currentModel,
  getAgentAuthorizedTools,
  getModelLabel,
  isActiveBusy,
  isActiveReadOnly,
  openConfirm,
  openLibrary,
  regenerateLastReply,
  selectedAgent,
  sendWsMessage,
  showToast,
  startNewChat,
  state,
  stopGeneration,
} from '../lib/store.js';

const emit = defineEmits(['rename-chat', 'open-agent-editor']);

const messagesEl = ref(null);
const mainEl = ref(null);
const mainWidth = ref(0);
const draftEl = ref(null);
const dockEl = ref(null);
const fileInputEl = ref(null);
const jumpVisible = ref(false);
const dockHeight = ref(150);

// 弹窗菜单锚点
const agentMenuRect = ref(null);
const modelMenuRect = ref(null);
const toolMenuRect = ref(null);
const widthMenuRect = ref(null);
const alignMenuRect = ref(null);

// 聊天区域对齐配置（持久化到 localStorage）
const CHAT_ALIGN_KEY = 'litechat_chat_align';
const ALIGN_OPTIONS = [
  { id: 'left', label: '左对齐', icon: 'alignLeft' },
  { id: 'center', label: '居中', icon: 'alignCenter' },
  { id: 'right', label: '右对齐', icon: 'alignRight' },
];
function loadInitialAlign() {
  try {
    const saved = localStorage.getItem(CHAT_ALIGN_KEY);
    if (ALIGN_OPTIONS.some((o) => o.id === saved)) return saved;
  } catch {
    // 忽略存储不可用
  }
  return 'center';
}
const chatAlign = ref(loadInitialAlign());
const alignTrackEl = ref(null);
const alignIndex = computed(() => Math.max(0, ALIGN_OPTIONS.findIndex((o) => o.id === chatAlign.value)));
const currentAlignOption = computed(() => ALIGN_OPTIONS[alignIndex.value] || ALIGN_OPTIONS[1]);
function setChatAlign(id) {
  chatAlign.value = id;
  try {
    localStorage.setItem(CHAT_ALIGN_KEY, id);
  } catch {
    // 忽略存储不可用
  }
}
function setAlignIndex(idx) {
  const clamped = Math.max(0, Math.min(ALIGN_OPTIONS.length - 1, idx));
  setChatAlign(ALIGN_OPTIONS[clamped].id);
}
function pickAlignByPointer(event) {
  const track = alignTrackEl.value;
  if (!track) return;
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  setAlignIndex(Math.round(ratio * (ALIGN_OPTIONS.length - 1)));
}
function onAlignTrackDown(event) {
  const track = event.currentTarget;
  track.setPointerCapture?.(event.pointerId);
  pickAlignByPointer(event);
  track.onpointermove = (moveEvent) => pickAlignByPointer(moveEvent);
  track.onlostpointercapture = () => { track.onpointermove = null; };
}
function onAlignTrackKey(event) {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
    event.preventDefault();
    setAlignIndex(alignIndex.value - 1);
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
    event.preventDefault();
    setAlignIndex(alignIndex.value + 1);
  } else if (event.key === 'Home') {
    event.preventDefault();
    setAlignIndex(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    setAlignIndex(ALIGN_OPTIONS.length - 1);
  }
}
function openAlignMenu(event) {
  alignMenuRect.value = event.currentTarget.getBoundingClientRect();
}

// 聊天区域宽度分段配置（按当前显示器逻辑可用宽度的比例动态计算，适配不同分辨率与 DPI 缩放）
const CHAT_WIDTH_KEY = 'litechat_chat_width';
const WIDTH_OPTIONS = [
  { id: 'narrow', label: '窄', ratio: 0.45 },
  { id: 'normal', label: '适中', ratio: 0.6 },
  { id: 'wide', label: '宽', ratio: 0.74 },
  { id: 'wider', label: '更宽', ratio: 0.88 },
  { id: 'full', label: '铺满', ratio: 1 },
];
function loadInitialWidthIndex() {
  try {
    const saved = localStorage.getItem(CHAT_WIDTH_KEY);
    const idx = WIDTH_OPTIONS.findIndex((o) => o.id === saved);
    if (idx >= 0) return idx;
  } catch {
    // 忽略存储不可用
  }
  return 1; // 默认「适中」60%
}
const widthIndex = ref(loadInitialWidthIndex());
const widthTrackEl = ref(null);
const currentWidthOption = computed(() => WIDTH_OPTIONS[widthIndex.value] || WIDTH_OPTIONS[1]);
const widthFillPercent = computed(() => (widthIndex.value / (WIDTH_OPTIONS.length - 1)) * 100);
const computedChatWidthPx = computed(() => {
  const w = mainWidth.value || window.innerWidth;
  if (w < 680) return Math.max(0, w - 28);
  const available = Math.max(320, w - 64);
  const opt = currentWidthOption.value;
  if (opt.ratio >= 1) return available;
  const target = Math.round(available * opt.ratio);
  const minReadable = Math.min(available, 540);
  return Math.max(minReadable, target);
});
const isMobileChatViewport = computed(() => mainWidth.value > 0 && mainWidth.value <= 680);
const computedChatWidthCss = computed(() => {
  if (state.project || isMobileChatViewport.value) return '100%';
  return `${computedChatWidthPx.value}px`;
});
const currentWidthDisplay = computed(() => `${Math.round(currentWidthOption.value.ratio * 100)}%`);

function updateMainMetrics() {
  mainWidth.value = mainEl.value?.clientWidth || window.innerWidth || 0;
}

let dprMedia = null;
function onDprChange() {
  updateMainMetrics();
  watchDpr();
}
function watchDpr() {
  if (dprMedia) {
    if (dprMedia.removeEventListener) dprMedia.removeEventListener('change', onDprChange);
    else dprMedia.removeListener?.(onDprChange);
  }
  if (!window.matchMedia) return;
  dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  if (dprMedia.addEventListener) dprMedia.addEventListener('change', onDprChange);
  else dprMedia.addListener?.(onDprChange);
}

function setWidthIndex(idx) {
  const clamped = Math.max(0, Math.min(WIDTH_OPTIONS.length - 1, idx));
  widthIndex.value = clamped;
  try {
    localStorage.setItem(CHAT_WIDTH_KEY, WIDTH_OPTIONS[clamped].id);
  } catch {
    // 忽略存储不可用
  }
}

function pickWidthByPointer(event) {
  const track = widthTrackEl.value;
  if (!track) return;
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  setWidthIndex(Math.round(ratio * (WIDTH_OPTIONS.length - 1)));
}

function onWidthTrackDown(event) {
  const track = event.currentTarget;
  track.setPointerCapture?.(event.pointerId);
  pickWidthByPointer(event);
  track.onpointermove = (moveEvent) => pickWidthByPointer(moveEvent);
  track.onlostpointercapture = () => { track.onpointermove = null; };
}

function onWidthTrackKey(event) {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
    event.preventDefault();
    setWidthIndex(widthIndex.value - 1);
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
    event.preventDefault();
    setWidthIndex(widthIndex.value + 1);
  } else if (event.key === 'Home') {
    event.preventDefault();
    setWidthIndex(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    setWidthIndex(WIDTH_OPTIONS.length - 1);
  }
}

function openWidthMenu(event) {
  widthMenuRect.value = event.currentTarget.getBoundingClientRect();
}

const hasChatFiles = computed(() => {
  if (!state.activeChatId) return false;
  const fromMessages = state.messages.reduce((sum, m) => sum + (m.files?.length || 0), 0);
  const fromChat = state.chats.find((c) => c.id === state.activeChatId)?.fileCount
    ?? state.activeChat?.fileCount
    ?? 0;
  return fromMessages > 0 || fromChat > 0;
});

// 模型菜单交互状态（悬浮详情、思考深度二级菜单、移动端视图切换）
const modelMenuView = ref('models'); // 'models' | 'reasoning'
const hoveredModelInfo = ref(null);
const modelTooltipEl = ref(null);
const modelTooltipPos = ref({ left: 0, top: 0 });
const reasoningSubmenuOpen = ref(false);
const reasoningSubmenuEl = ref(null);
const reasoningSubmenuPos = ref({ left: 0, top: 0 });
const isMobileModelSheet = ref(false);
let submenuCloseTimer = null;

const canHoverMedia = window.matchMedia('(hover: hover) and (min-width: 681px)');
const mobileSheetMedia = window.matchMedia('(max-width: 680px)');

// 语音识别状态
const isRecording = ref(false);
let recognizer = null;
let voiceManualStop = false;
let voiceBaseText = '';
let voiceCommittedText = '';
let voiceRestartTimer = null;

/**
 * 清理语音识别结果中的多余空格（保留英文单词之间的正常单个空格）
 */
function cleanSpeechText(raw) {
  let text = String(raw || '').replace(/[\u3000\t\r\n]+/g, ' ');
  // 连续空格压缩为一个
  text = text.replace(/ {2,}/g, ' ');
  // 反复移除中文字符之间的空格
  const cjk = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
  const cjkGap = new RegExp(`([${cjk}])\\s+(?=[${cjk}])`, 'g');
  text = text.replace(cjkGap, '$1');
  // 移除中文/英文与中文标点之间的多余空格
  const cjkPunct = '，。！？、；：（）「」『』《》【】“”‘’—…';
  text = text.replace(new RegExp(`\\s+([${cjkPunct}])`, 'g'), '$1');
  text = text.replace(new RegExp(`([${cjkPunct}])\\s+`, 'g'), '$1');
  // 移除中文与英文/数字之间常见的识别多余空格
  text = text.replace(new RegExp(`([${cjk}])\\s+(?=[A-Za-z0-9])`, 'g'), '$1');
  text = text.replace(new RegExp(`([A-Za-z0-9])\\s+(?=[${cjk}])`, 'g'), '$1');
  // 移除英文半角标点前的多余空格
  text = text.replace(/\s+([,.!?;:])/g, '$1');
  return text.trim();
}

// 静态 SVG 波形（仅空会话展示）
const tracePaths = Array.from({ length: 32 }, (_, i) => {
  const t = i / 31;
  return {
    d: `M0 80 C140 80 156 ${8 + t * 160} 244 ${92 - t * 48} S336 ${-78 + t * 260} 413 ${86 + 30 * t} S495 ${26 - t * 28} 640 82`,
    opacity: 0.32 + t * 0.52,
  };
});

const ideas = [
  { title: '撰写邮件', prompt: '帮我写一封简洁、友好的邮件，内容是：', icon: 'pen' },
  { title: '编写代码', prompt: '请帮我用 JavaScript 实现以下功能，并解释关键代码：', icon: 'code' },
  { title: '头脑风暴', prompt: '请针对以下主题，提供 5 个不同角度的创意：', icon: 'nodes' },
  { title: '制定计划', prompt: '请帮我制定一份可执行的计划，目标是：', icon: 'calendar' },
];

const isWelcome = computed(() => !state.activeChatId);
const activeAgentTools = computed(() => getAgentAuthorizedTools(selectedAgent.value));

const headerAgentName = computed(() => {
  if (selectedAgent.value) return selectedAgent.value.name;
  if (state.activeChat) return state.activeChat.agentName || '已删除助手';
  return state.agents.length === 0 ? '添加助手' : '选择助手';
});

const canRegenerate = computed(() => {
  if (!state.activeChatId || isActiveReadOnly.value || isActiveBusy.value || activePendingToolCall.value) {
    return false;
  }
  const len = state.messages.length;
  if (len < 2) return false;
  const last = state.messages[len - 1];
  const prev = state.messages[len - 2];
  return last.role === 'assistant' && prev.role === 'user' && !(last.toolCalls && last.toolCalls.length > 0);
});

// 移动端点击展开 Token 用量
const tapUsageMedia = window.matchMedia('(max-width: 850px), (hover: none)');

function getMessageUsage(msg, index) {
  if (msg.role === 'user') {
    const next = state.messages[index + 1];
    return next && next.role === 'assistant' && next.status !== 'running' ? next.usage : null;
  }
  return msg.status !== 'running' ? msg.usage : null;
}

function getMessageDurationMs(msg, index) {
  if (msg.role === 'user') {
    const next = state.messages[index + 1];
    return next && next.role === 'assistant' && next.status !== 'running' ? next.durationMs : null;
  }
  return msg.status !== 'running' ? msg.durationMs : null;
}

function shouldRenderUsageBar(msg, index) {
  if (msg.role === 'user') {
    const next = state.messages[index + 1];
    return Boolean(next && next.role === 'assistant' && next.status !== 'running');
  }
  return msg.status !== 'running';
}

function onMessageClick(event, msg) {
  if (!tapUsageMedia.matches) return;
  if (event.target.closest('button, a, details')) return;
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  state.expandedUsageMsgId = state.expandedUsageMsgId === msg.id ? '' : msg.id;
}

function onStageClick(event) {
  if (!tapUsageMedia.matches) return;
  if (!event.target.closest('.message')) {
    state.expandedUsageMsgId = '';
  }
}

function nearBottom() {
  const el = messagesEl.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 100;
}

function updateScroll(forceBottom = false) {
  const el = messagesEl.value;
  if (!el) return;
  if (forceBottom) {
    el.scrollTop = el.scrollHeight;
  }
  jumpVisible.value = !nearBottom();
}

watch(
  () => state.messages.length,
  async () => {
    const follow = nearBottom();
    await nextTick();
    updateScroll(follow);
  },
);

watch(
  [() => state.messages.at(-1)?.text, () => state.messages.at(-1)?.toolCalls?.length],
  async () => {
    if (nearBottom()) {
      await nextTick();
      updateScroll(true);
    }
  },
);

function resizeTextarea() {
  const el = draftEl.value;
  if (!el) return;
  el.style.height = '';
  el.style.height = `${Math.min(Math.max(el.scrollHeight, 52), 226)}px`;
}

watch(() => state.draftText, () => nextTick(resizeTextarea));

async function copyText(text) {
  const ok = await copyToClipboard(text);
  showToast(ok ? '已复制到剪贴板' : '复制失败，请手动选中文本');
}

function openSidebar() {
  if (window.matchMedia('(max-width: 850px)').matches) {
    state.drawerOpen = true;
  } else {
    state.sidebarCollapsed = false;
  }
}

function handleAgentBtnClick(event) {
  if (!state.agents.length && !state.activeChat) {
    emit('open-agent-editor', null);
    return;
  }
  agentMenuRect.value = event.currentTarget.getBoundingClientRect();
}

function pickAgent(agent) {
  agentMenuRect.value = null;
  if (state.activeChat && state.activeChat.agentId === agent.id) return;
  if (state.activeChat) startNewChat();
  state.selectedAgentId = agent.id;
  state.selectedProviderId = agent.providerId;
  state.selectedModelId = agent.modelId;
  state.selectedReasoningEffort = agent.reasoningEffort || '';
}

function cancelCloseSubmenu() {
  clearTimeout(submenuCloseTimer);
  submenuCloseTimer = null;
}

function scheduleCloseSubmenu() {
  cancelCloseSubmenu();
  submenuCloseTimer = setTimeout(() => {
    reasoningSubmenuOpen.value = false;
  }, 160);
}

function closeModelMenu() {
  cancelCloseSubmenu();
  modelMenuRect.value = null;
  modelMenuView.value = 'models';
  hoveredModelInfo.value = null;
  reasoningSubmenuOpen.value = false;
}

function isCurrentModelItem(providerId, modelId) {
  return Boolean(
    currentModel.value &&
      currentModel.value.providerId === providerId &&
      currentModel.value.modelId === modelId,
  );
}

function computeSidePos(menuRect, itemRect, panelW, panelH, gap = 6) {
  const rightSpace = window.innerWidth - menuRect.right - gap - 8;
  const leftSpace = menuRect.left - gap - 8;
  let left = menuRect.right + gap;
  if (rightSpace < panelW && leftSpace >= panelW) {
    left = menuRect.left - panelW - gap;
  } else if (rightSpace < panelW) {
    left = Math.max(8, window.innerWidth - panelW - 8);
  }
  const top = Math.max(8, Math.min(window.innerHeight - panelH - 8, itemRect.top - 6));
  return { left, top };
}

async function onModelHover(event, model, provider) {
  if (!canHoverMedia.matches) return;
  cancelCloseSubmenu();
  reasoningSubmenuOpen.value = false;
  const itemEl = event.currentTarget;
  const menuEl = itemEl?.closest('.pop-menu');
  if (!itemEl || !menuEl) return;
  const menuRect = menuEl.getBoundingClientRect();
  const itemRect = itemEl.getBoundingClientRect();
  hoveredModelInfo.value = { model, provider };
  modelTooltipPos.value = computeSidePos(menuRect, itemRect, 240, 128, 8);
  await nextTick();
  if (!hoveredModelInfo.value || !modelTooltipEl.value) return;
  const w = modelTooltipEl.value.offsetWidth || 240;
  const h = modelTooltipEl.value.offsetHeight || 128;
  modelTooltipPos.value = computeSidePos(menuRect, itemRect, w, h, 8);
}

function onModelLeave() {
  hoveredModelInfo.value = null;
}

async function openReasoningSubmenu(event) {
  cancelCloseSubmenu();
  hoveredModelInfo.value = null;
  if (mobileSheetMedia.matches) {
    modelMenuView.value = 'reasoning';
    return;
  }
  const itemEl = event.currentTarget;
  const menuEl = itemEl?.closest('.pop-menu');
  if (!itemEl || !menuEl) return;
  const menuRect = menuEl.getBoundingClientRect();
  const itemRect = itemEl.getBoundingClientRect();
  reasoningSubmenuOpen.value = true;
  reasoningSubmenuPos.value = computeSidePos(menuRect, itemRect, 210, 280, 4);
  await nextTick();
  if (!reasoningSubmenuOpen.value || !reasoningSubmenuEl.value) return;
  const w = reasoningSubmenuEl.value.offsetWidth || 210;
  const h = reasoningSubmenuEl.value.offsetHeight || 280;
  reasoningSubmenuPos.value = computeSidePos(menuRect, itemRect, w, h, 4);
}

function onReasoningTriggerEnter(event) {
  if (!canHoverMedia.matches) return;
  openReasoningSubmenu(event);
}

function onReasoningTriggerClick(event) {
  if (mobileSheetMedia.matches) {
    modelMenuView.value = 'reasoning';
    return;
  }
  if (reasoningSubmenuOpen.value) {
    cancelCloseSubmenu();
    reasoningSubmenuOpen.value = false;
  } else {
    openReasoningSubmenu(event);
  }
}

async function pickReasoningEffort(value) {
  closeModelMenu();
  if (value === state.selectedReasoningEffort) return;
  if (state.activeChat) {
    try {
      const res = await apiRequest(`/api/chats/${state.activeChat.id}/reasoning`, {
        method: 'PUT',
        body: { reasoningEffort: value },
      });
      state.activeChat = { ...state.activeChat, ...res.conversation };
      state.selectedReasoningEffort = res.conversation.reasoningEffort || '';
    } catch (err) {
      showToast(err.message || '切换思考深度失败');
    }
  } else {
    state.selectedReasoningEffort = value;
  }
}

function openModelMenu(event) {
  if (!selectedAgent.value && !state.activeChat) {
    handleAgentBtnClick(event);
    return;
  }
  cancelCloseSubmenu();
  modelMenuView.value = 'models';
  hoveredModelInfo.value = null;
  reasoningSubmenuOpen.value = false;
  isMobileModelSheet.value = mobileSheetMedia.matches;
  modelMenuRect.value = event.currentTarget.getBoundingClientRect();
}

async function pickModel(model) {
  closeModelMenu();
  if (
    currentModel.value &&
    currentModel.value.providerId === model.providerId &&
    currentModel.value.modelId === model.modelId
  ) {
    return;
  }
  if (isActiveBusy.value || activePendingToolCall.value) {
    showToast('请先完成当前对话轮次');
    return;
  }
  if (state.activeChat) {
    openConfirm({
      title: '切换模型',
      message: `切换至 ${model.providerName} · ${model.modelId} 后，后续请求会将此会话历史发送至上游「${model.providerName}」。`,
      confirmText: '确认切换',
      onConfirm: async () => {
        try {
          const res = await apiRequest(`/api/chats/${state.activeChat.id}/model`, {
            method: 'PUT',
            body: { providerId: model.providerId, modelId: model.modelId },
          });
          state.activeChat = { ...state.activeChat, ...res.conversation };
          state.selectedProviderId = model.providerId;
          state.selectedModelId = model.modelId;
          showToast('模型已切换');
        } catch (err) {
          showToast(err.message || '切换模型失败');
        }
      },
    });
  } else {
    state.selectedProviderId = model.providerId;
    state.selectedModelId = model.modelId;
  }
}

function openToolMenu(event) {
  if (!selectedAgent.value) {
    handleAgentBtnClick(event);
    return;
  }
  toolMenuRect.value = event.currentTarget.getBoundingClientRect();
}

function fillIdea(promptText) {
  state.draftText = state.draftText ? `${state.draftText}\n${promptText}` : promptText;
  nextTick(() => draftEl.value?.focus());
}

// 输入框发送历史上下键切换（保留当前未发送草稿，仅在首行按上键 / 末行按下键时触发）
const historyIndex = ref(-1);
const historyDraft = ref('');
const sentHistory = computed(() => {
  const list = [];
  for (const m of state.messages) {
    if (m.role !== 'user') continue;
    const text = typeof m.text === 'string' ? m.text : '';
    if (!text.trim()) continue;
    if (list.length && list.at(-1) === text) continue;
    list.push(text);
  }
  return list;
});

function resetInputHistory() {
  historyIndex.value = -1;
  historyDraft.value = '';
}

watch(() => state.activeChatId, resetInputHistory);

function onDraftInput() {
  if (historyIndex.value !== -1) {
    historyIndex.value = -1;
    historyDraft.value = '';
  }
}

function applyHistoryText(text, caretToStart) {
  state.draftText = text;
  nextTick(() => {
    resizeTextarea();
    const el = draftEl.value;
    if (!el) return;
    const pos = caretToStart ? 0 : el.value.length;
    el.setSelectionRange(pos, pos);
  });
}

function handleDraftKeydown(e) {
  if (e.isComposing) return;
  if (e.key === 'Enter' && !e.shiftKey && !window.matchMedia('(pointer: coarse)').matches) {
    e.preventDefault();
    if (!isActiveBusy.value) handleSendClick();
    return;
  }
  const el = draftEl.value;
  if (!el || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  // 存在选区时保留原生光标行为
  if (el.selectionStart !== el.selectionEnd) return;

  if (e.key === 'ArrowUp') {
    const list = sentHistory.value;
    if (!list.length) return;
    // 仅当光标位于第一行时才切换历史，避免干扰多行文本上下移动光标
    const onFirstLine = !el.value.slice(0, el.selectionStart).includes('\n');
    if (!onFirstLine) return;
    e.preventDefault();
    if (historyIndex.value === -1) {
      historyDraft.value = state.draftText;
      historyIndex.value = list.length - 1;
    } else if (historyIndex.value > 0) {
      historyIndex.value -= 1;
    }
    applyHistoryText(list[historyIndex.value], true);
    return;
  }

  if (e.key === 'ArrowDown' && historyIndex.value !== -1) {
    // 仅当光标位于最后一行时才向后切换或还原草稿
    const onLastLine = !el.value.slice(el.selectionEnd).includes('\n');
    if (!onLastLine) return;
    e.preventDefault();
    const list = sentHistory.value;
    if (historyIndex.value < list.length - 1) {
      historyIndex.value += 1;
      applyHistoryText(list[historyIndex.value], false);
    } else {
      const saved = historyDraft.value;
      resetInputHistory();
      applyHistoryText(saved, false);
    }
  }
}

function handleSendClick() {
  if (isActiveBusy.value) {
    stopGeneration();
    return;
  }
  stopVoice();
  const sent = sendWsMessage(state.draftText);
  if (sent) resetInputHistory();
}

async function uploadFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  for (const file of files) {
    if (state.draftAttachments.length >= 6) {
      showToast('每次最多添加 6 个附件');
      break;
    }
    const isImage = /^image\/(png|jpeg|gif|webp)$/i.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
    if (isImage && currentModel.value && !currentModel.value.supportsVision) {
      showToast('当前模型不支持图片，请先切换模型');
      continue;
    }
    const formData = new FormData();
    formData.append('file', file);
    try {
      const res = await apiRequest('/api/files/drafts', {
        method: 'POST',
        body: formData,
        isFormData: true,
      });
      if (res?.draft) {
        state.draftAttachments.push(res.draft);
      }
    } catch (err) {
      showToast(err.message || '附件上传失败');
    }
  }
}

function onFileChange(event) {
  uploadFiles(event.target.files);
  event.target.value = '';
}

function onPaste(event) {
  if (event.clipboardData?.files?.length) {
    event.preventDefault();
    uploadFiles(event.clipboardData.files);
  }
}

async function removeDraftAttachment(index) {
  const item = state.draftAttachments[index];
  if (!item) return;
  state.draftAttachments.splice(index, 1);
  if (item.version) return;
  try {
    await apiRequest(`/api/files/drafts/${item.id}`, { method: 'DELETE' });
  } catch {
    // 忽略清理失败
  }
}

function stopVoice() {
  voiceManualStop = true;
  clearTimeout(voiceRestartTimer);
  voiceRestartTimer = null;
  const r = recognizer;
  recognizer = null;
  isRecording.value = false;
  try {
    r?.abort();
  } catch {
    // 忽略
  }
}

function startRecognitionSession(Speech) {
  const r = new Speech();
  let sessionFinal = '';
  let fatalError = false;

  r.lang = 'zh-CN';
  r.continuous = true;
  r.interimResults = true;
  recognizer = r;
  isRecording.value = true;

  r.onresult = (e) => {
    if (recognizer !== r) return;
    let finalPart = '';
    let interimPart = '';
    for (let i = 0; i < e.results.length; i += 1) {
      const seg = e.results[i][0]?.transcript || '';
      if (e.results[i].isFinal) finalPart += seg;
      else interimPart += seg;
    }
    sessionFinal = cleanSpeechText(finalPart);
    const merged = cleanSpeechText(`${voiceCommittedText}${finalPart}${interimPart}`);
    state.draftText = voiceBaseText ? `${voiceBaseText}${merged}` : merged;
  };

  r.onend = () => {
    if (recognizer !== r) return;
    recognizer = null;
    if (sessionFinal) {
      voiceCommittedText = cleanSpeechText(`${voiceCommittedText}${sessionFinal}`);
    }
    // 用户未主动停止且未遇到致命错误时，自动续接监听，避免短暂静音自动中断
    if (!voiceManualStop && !fatalError && state.online) {
      voiceRestartTimer = setTimeout(() => {
        if (!voiceManualStop && !recognizer && state.online) {
          try {
            startRecognitionSession(Speech);
          } catch {
            stopVoice();
            showToast('语音输入已停止，请重试或输入文字');
          }
        }
      }, 180);
      return;
    }
    isRecording.value = false;
    draftEl.value?.focus();
  };

  r.onerror = (e) => {
    if (recognizer !== r) return;
    // 静音超时（no-speech）不视为致命错误，交给 onend 自动续接
    if (e.error === 'no-speech') return;
    if (e.error === 'aborted' && voiceManualStop) return;
    fatalError = true;
    voiceManualStop = true;
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
    recognizer = null;
    isRecording.value = false;
    showToast(
      e.error === 'not-allowed' || e.error === 'service-not-allowed'
        ? '麦克风权限被拒绝，请在浏览器中允许访问'
        : '语音识别失败，请重试或输入文字',
    );
  };

  r.start();
}

function toggleVoice() {
  if (isRecording.value) {
    voiceManualStop = true;
    clearTimeout(voiceRestartTimer);
    voiceRestartTimer = null;
    if (recognizer) {
      const r = recognizer;
      try {
        r.stop();
      } catch {
        stopVoice();
      }
    } else {
      isRecording.value = false;
    }
    return;
  }
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Speech || !window.isSecureContext) {
    showToast('当前浏览器或访问环境（非 HTTPS）不支持语音输入，请使用文字输入');
    return;
  }
  try {
    voiceManualStop = false;
    voiceBaseText = state.draftText;
    voiceCommittedText = '';
    startRecognitionSession(Speech);
  } catch {
    stopVoice();
    showToast('语音输入不可用，请使用文字输入');
  }
}

let resizeObserver = null;
let mainResizeObserver = null;
onMounted(() => {
  updateMainMetrics();
  watchDpr();
  window.addEventListener('resize', updateMainMetrics, { passive: true });
  if (mainEl.value && window.ResizeObserver) {
    mainResizeObserver = new ResizeObserver(updateMainMetrics);
    mainResizeObserver.observe(mainEl.value);
  }
  if (dockEl.value && window.ResizeObserver) {
    resizeObserver = new ResizeObserver(() => {
      dockHeight.value = dockEl.value?.offsetHeight || 150;
      updateScroll();
    });
    resizeObserver.observe(dockEl.value);
  }
});

const thinkingNow = ref(Date.now());
let thinkingTimer = null;

function formatElapsedLive(msg) {
  const start = Number(msg?.createdAt || thinkingNow.value);
  const elapsedSec = Math.max(0, (thinkingNow.value - start) / 1000);
  if (elapsedSec < 60) return `${elapsedSec.toFixed(1)}s`;
  const m = Math.floor(elapsedSec / 60);
  const s = Math.floor(elapsedSec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function getThinkingLabel(msg) {
  if (!msg?.text && !msg?.toolCalls?.length) return '正在思考';
  if (msg?.toolCalls?.length) return '正在思考';
  return '正在生成';
}

const hasRunningMessage = computed(() => state.messages.some((m) => m.status === 'running'));
watch(
  hasRunningMessage,
  (running) => {
    clearInterval(thinkingTimer);
    thinkingTimer = null;
    if (running) {
      thinkingNow.value = Date.now();
      thinkingTimer = setInterval(() => {
        thinkingNow.value = Date.now();
      }, 100);
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  cancelCloseSubmenu();
  stopVoice();
  clearInterval(thinkingTimer);
  thinkingTimer = null;
  window.removeEventListener('resize', updateMainMetrics);
  if (dprMedia) {
    if (dprMedia.removeEventListener) dprMedia.removeEventListener('change', onDprChange);
    else dprMedia.removeListener?.(onDprChange);
  }
  mainResizeObserver?.disconnect();
  resizeObserver?.disconnect();
});
watch(() => state.selectedAgentId, () => { state.templateVersion = ''; });
</script>

<template>
  <main
    ref="mainEl"
    :class="[{ welcome: isWelcome }, state.project || isMobileChatViewport ? '' : `align-${chatAlign}`]"
    :style="{ '--box': `${dockHeight}px`, '--width': computedChatWidthCss }"
  >
    <header class="top between">
      <button
        v-if="state.sidebarCollapsed && !state.project"
        class="ico desktop"
        aria-label="展开历史栏"
        title="展开历史栏"
        @click="openSidebar"
      >
        <Icon name="panel" :size="21" />
      </button>
      <button
        v-if="!state.project" class="ico mobile"
        aria-label="展开历史栏"
        title="展开历史栏"
        @click="openSidebar"
      >
        <Icon name="panel" :size="21" />
      </button>

      <div class="row choices">
        <button
          id="agent"
          class="pick"
          :title="headerAgentName"
          @click="handleAgentBtnClick"
        >
          <template v-if="!state.agents.length && !state.activeChat">
            <Icon name="plus" :size="20" />
            <span>添加助手</span>
          </template>
          <template v-else>
            <AgentFace :name="selectedAgent?.icon || state.activeChat?.agentIcon || 'bot'" />
            <span class="ell">{{ headerAgentName }}</span>
            <Icon name="chev" :size="16" />
          </template>
        </button>
      </div>

      <div class="grow desktop"></div>

      <div class="row">
        <button
          v-if="!state.project"
          id="chatAlign"
          class="ico desktop"
          aria-label="调整聊天区域对齐"
          :title="`对齐方式：${currentAlignOption.label}`"
          @click="openAlignMenu"
        >
          <Icon :name="currentAlignOption.icon" :size="19" />
        </button>
        <button
          v-if="!state.project"
          id="chatWidth"
          class="ico desktop"
          aria-label="调整聊天区域宽度"
          :title="`聊天区域宽度：${currentWidthOption.label}`"
          @click="openWidthMenu"
        >
          <Icon name="chatWidth" :size="20" />
        </button>
        <button
          v-if="state.activeChatId && !state.project"
          id="chatFiles"
          class="ico"
          :disabled="!hasChatFiles"
          aria-label="对话文件"
          :title="hasChatFiles ? '对话文件' : '当前对话暂无文件'"
          @click="openLibrary({ conversationId: state.activeChatId })"
        >
          <Icon name="folder" :size="21" />
        </button>
        <button
          class="ico mobile"
          aria-label="新建对话"
          title="新建对话"
          @click="startNewChat"
        >
          <Icon name="edit" :size="21" />
        </button>
      </div>
    </header>

    <div v-if="!state.online" id="network" role="status">
      已离线 · 消息与工具确认不会自动提交。正在等待网络恢复…
    </div>
    <div v-else-if="state.wsDisconnected" id="network" role="status">
      与后端连接已断开 · 正在自动重连…
    </div>

    <div class="stage" @click="onStageClick">
      <div
        ref="messagesEl"
        id="messages"
        aria-label="聊天内容"
        @scroll="updateScroll(false)"
      >
        <div class="center">
          <div
            v-for="(msg, idx) in state.messages"
            :key="msg.id"
            :id="msg.id"
            class="message"
            :class="{
              mine: msg.role === 'user',
              expanded: state.expandedUsageMsgId === msg.id,
            }"
            @click="onMessageClick($event, msg)"
          >
            <!-- 用户消息 -->
            <template v-if="msg.role === 'user'">
              <div v-if="msg.files && msg.files.length" class="row wrap messageFiles">
                <button
                  v-for="file in msg.files"
                  :key="file.id"
                  :title="file.name"
                  @click.stop="openLibrary({ conversationId: state.activeChatId, fileId: file.id, version: file.version })"
                >
                  <img v-if="file.isImage" :src="`/api/files/${file.id}?version=${file.version}`" :alt="file.name" />
                  <template v-else>
                    <Icon name="file" :size="17" />
                    <span class="ell">{{ file.name }}</span>
                  </template>
                </button>
              </div>
              <div>{{ msg.text }}</div>
            </template>

            <!-- 助手消息 -->
            <template v-else>
              <div class="msg-head row">
                <AgentFace :name="selectedAgent?.icon || state.activeChat?.agentIcon || 'bot'" />
                <b>{{ selectedAgent?.name || state.activeChat?.agentName || '助手' }}</b>
                <small>{{ msg.modelLabel || getModelLabel(state.activeChat?.providerId, state.activeChat?.modelId) }}</small>
                <span v-if="state.activeChat?.source === 'siri'" class="chip">Siri</span>
              </div>

              <div class="answer">
                <template v-for="part in splitAssistantReply(msg)" :key="part.key">
                  <ToolCallCard v-if="part.call" :call="part.call" @copy="copyText" />
                  <div v-else class="prose">
                    <template v-for="(blk, bi) in parseMarkdownBlocks(part.text)" :key="bi">
                      <span v-if="blk.type === 'text'" v-html="blk.html"></span>
                      <div v-else class="codeBox">
                        <div class="between">
                          <span>{{ blk.lang }}</span>
                          <button @click.stop="copyText(blk.code)">
                            <Icon name="copy" :size="16" />复制
                          </button>
                        </div>
                        <pre>{{ blk.code }}</pre>
                      </div>
                    </template>
                  </div>
                </template>
                <div v-if="msg.status === 'running'" class="thinking-bar" role="status" aria-live="polite">
                  <span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span>
                  <span class="thinking-label">{{ getThinkingLabel(msg) }}</span>
                  <span class="thinking-sep" aria-hidden="true"></span>
                  <span class="thinking-timer">{{ formatElapsedLive(msg) }}</span>
                </div>

                <!-- 助手生成的文件 -->
                <div v-if="msg.files && msg.files.length" class="row wrap messageFiles">
                  <button
                    v-for="file in msg.files"
                    :key="file.id"
                    :title="file.name"
                    @click.stop="openLibrary({ conversationId: state.activeChatId, fileId: file.id, version: file.version })"
                  >
                    <img v-if="file.isImage" :src="`/api/files/${file.id}?version=${file.version}`" :alt="file.name" />
                    <template v-else>
                      <Icon name="file" :size="17" />
                      <span class="ell">{{ file.name }}</span>
                    </template>
                  </button>
                </div>

                <div v-if="msg.statusText" class="status">{{ msg.statusText }}</div>

                <div v-if="msg.status !== 'running'" class="msgActions">
                  <button
                    class="ico"
                    title="复制回答"
                    aria-label="复制回答"
                    @click.stop="copyText(msg.text)"
                  >
                    <Icon name="copy" :size="18" />
                  </button>
                  <button
                    v-if="canRegenerate && idx === state.messages.length - 1"
                    class="ico"
                    title="重新生成"
                    aria-label="重新生成"
                    @click.stop="regenerateLastReply"
                  >
                    <Icon name="retry" :size="18" />
                  </button>
                  <div
                    v-if="shouldRenderUsageBar(msg, idx)"
                    class="usage"
                    aria-label="本次回复的 Token 用量"
                    title="输入（未命中缓存） / 输出（不含思考） / 缓存 / 思考；— 表示未上报"
                  >
                    <span title="输入（已扣除缓存）" aria-label="输入">
                      <Icon name="up" :size="13" />
                      <b>{{ formatTokenCount(getMessageUsage(msg, idx)?.inputTokens) }}</b>
                    </span>
                    <span title="输出（已扣除思考）" aria-label="输出">
                      <Icon name="down" :size="13" />
                      <b>{{ formatTokenCount(getMessageUsage(msg, idx)?.outputTokens) }}</b>
                    </span>
                    <span title="缓存命中" aria-label="缓存">
                      <Icon name="zap" :size="13" />
                      <b>{{ formatTokenCount(getMessageUsage(msg, idx)?.cachedTokens) }}</b>
                    </span>
                    <span title="思考推理" aria-label="思考">
                      <Icon name="bulb" :size="13" />
                      <b>{{ formatTokenCount(getMessageUsage(msg, idx)?.reasoningTokens) }}</b>
                    </span>
                    <span title="AI 处理耗时" aria-label="耗时">
                      <Icon name="clock" :size="13" />
                      <b>{{ formatDuration(getMessageDurationMs(msg, idx)) }}</b>
                    </span>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>

      <button
        v-show="jumpVisible && !isWelcome"
        id="jump"
        class="ico"
        aria-label="回到底部"
        title="回到底部"
        @click="updateScroll(true)"
      >
        <Icon name="down" :size="20" />
      </button>

      <div class="center">
        <!-- 空会话静态线框波形 -->
        <div class="hero">
          <svg class="signal" viewBox="0 0 640 156" fill="none" aria-hidden="true">
            <defs>
              <linearGradient id="spectrum">
                <stop stop-color="var(--wave)" stop-opacity="0" />
                <stop offset=".23" stop-color="var(--wave)" />
                <stop offset=".6" stop-color="var(--accent)" />
                <stop offset=".78" stop-color="var(--accent)" />
                <stop offset="1" stop-color="var(--accent)" stop-opacity="0" />
              </linearGradient>
              <pattern id="field" width="16" height="16" patternUnits="userSpaceOnUse">
                <circle cx="8" cy="8" r=".85" fill="var(--hint)" />
              </pattern>
            </defs>
            <rect width="640" height="156" fill="url(#field)" opacity=".31" />
            <g stroke="url(#spectrum)" stroke-width="1.05">
              <path
                v-for="(t, i) in tracePaths"
                :key="i"
                :d="t.d"
                :opacity="t.opacity"
              />
            </g>
          </svg>
          <h1>有什么可以帮你？</h1>
        </div>

        <div ref="dockEl" id="dock">
          <!-- 只读会话说明 -->
          <div v-if="isActiveReadOnly" class="locked">
            <Icon :name="!state.activeChat?.agentId ? 'lock' : 'wave'" :size="17" />
            <span v-if="!state.activeChat?.agentId"> 助手已删除，此会话仅可查看。</span>
            <span v-else> Siri / 快捷指令会话 · 仅供查看</span>
            <button class="link" @click="startNewChat">新建对话</button>
          </div>

          <!-- 输入框 -->
          <div v-else class="composer" id="composer">
            <div v-if="state.draftAttachments.length" id="photos">
              <div v-for="(file, i) in state.draftAttachments" :key="file.id" class="thumb">
                <button
                  :title="file.name"
                  @click="file.version ? openLibrary({conversationId:state.activeChatId,fileId:file.id,version:file.version}) : state.draftPreview = file"
                >
                  <img
                    v-if="file.isImage"
                    :src="file.version ? `/api/files/${file.id}?version=${file.version}` : `/api/files/drafts/${file.id}`"
                    :alt="file.name"
                  />
                  <template v-else>
                    <Icon name="file" :size="17" />
                    <span class="ell">{{ file.name }}</span>
                  </template>
                </button>
                <button
                  class="ico"
                  :aria-label="file.isImage ? '移除图片' : '移除文件'"
                  :title="file.isImage ? '移除图片' : '移除文件'"
                  @click="removeDraftAttachment(i)"
                >
                  <Icon name="close" :size="16" />
                </button>
              </div>
            </div>

            <textarea
              ref="draftEl"
              v-model="state.draftText"
              id="draft"
              aria-label="消息输入框"
              rows="1"
              :placeholder="selectedAgent ? `给${selectedAgent.name}发送消息…` : '请先选择助手…'"
              @input="onDraftInput"
              @keydown="handleDraftKeydown"
              @paste="onPaste"
            ></textarea>

            <div class="between composeBar">
              <div class="row">
                <button
                  class="ico"
                  aria-label="添加图片或文件"
                  title="添加图片或文件"
                  @click="fileInputEl?.click()"
                >
                  <Icon name="attach" :size="21" />
                </button>
                <input
                  ref="fileInputEl"
                  hidden
                  type="file"
                  multiple
                  accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.csv,.json,.html,.css,.js,.svg"
                  @change="onFileChange"
                />
                <button
                  class="tool"
                  id="tools"
                  aria-label="工具"
                  title="工具"
                  @click="openToolMenu"
                >
                  <Icon name="tools" :size="19" />
                  <span>工具</span>
                  <Icon name="chev" :size="14" />
                </button>
                <span class="divider"></span>
                <button
                  id="model"
                  class="pick"
                  :title="currentModel ? `${currentModel.providerName} · ${currentModel.modelId}` : '选择模型'"
                  @click="openModelMenu"
                >
                  <span class="ell">
                    <span v-if="currentModel" class="upstream">{{ currentModel.providerName }} / </span>
                    {{ currentModel ? currentModel.modelId : '选择模型' }}
                  </span>
                  <Icon name="chev" :size="15" />
                </button>
              </div>

              <div class="row">
                <button
                  id="mic"
                  class="ico"
                  :aria-label="isRecording ? '停止录音' : '语音输入'"
                  :title="isRecording ? '停止录音' : '语音输入'"
                  :aria-pressed="isRecording"
                  @click="toggleVoice"
                >
                  <Icon :name="isRecording ? 'stop' : 'mic'" :size="21" />
                </button>
                <button
                  id="send"
                  :class="{ stopping: isActiveBusy }"
                  :aria-label="isActiveBusy ? '停止生成' : '发送'"
                  :title="isActiveBusy ? '停止生成' : '发送'"
                  :disabled="!state.online || (!isActiveBusy && Boolean(activePendingToolCall))"
                  @click="handleSendClick"
                >
                  <Icon :name="isActiveBusy ? 'stop' : 'up'" :size="isActiveBusy ? 18 : 22" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="suggestions">
          <button
            v-for="item in ideas"
            :key="item.title"
            class="idea"
            @click="fillIdea(item.prompt)"
          >
            <Icon :name="item.icon" :size="18" />
            <span class="between">
              {{ item.title }}
              <Icon name="arrow" :size="15" />
            </span>
          </button>
        </div>
      </div>
    </div>

    <!-- 聊天区域对齐方式分段弹窗 -->
    <PopMenu
      v-if="alignMenuRect"
      :anchor-rect="alignMenuRect"
      menu-class="width-pop-menu align-pop-menu"
      @close="alignMenuRect = null"
    >
      <div class="width-picker">
        <div class="between width-picker-head">
          <span>聊天区域对齐</span>
          <span class="width-picker-val">{{ currentAlignOption.label }}</span>
        </div>
        <div
          ref="alignTrackEl"
          class="width-track"
          role="slider"
          tabindex="0"
          aria-label="聊天区域对齐"
          :aria-valuemin="0"
          :aria-valuemax="ALIGN_OPTIONS.length - 1"
          :aria-valuenow="alignIndex"
          :aria-valuetext="currentAlignOption.label"
          @pointerdown="onAlignTrackDown"
          @keydown="onAlignTrackKey"
        >
          <div class="width-rail"></div>
          <div class="width-stops">
            <button
              v-for="(opt, idx) in ALIGN_OPTIONS"
              :key="opt.id"
              type="button"
              class="width-stop"
              :class="{ 'is-active': idx === alignIndex }"
              :title="opt.label"
              :aria-label="opt.label"
              @click.stop="setAlignIndex(idx)"
            >
              <span class="width-dot"></span>
            </button>
          </div>
        </div>
        <div class="width-labels">
          <button
            v-for="(opt, idx) in ALIGN_OPTIONS"
            :key="opt.id"
            type="button"
            class="width-label-btn"
            :class="{ 'is-active': idx === alignIndex }"
            @click="setAlignIndex(idx)"
          >{{ opt.label }}</button>
        </div>
      </div>
    </PopMenu>

    <!-- 聊天区域宽度分段配置弹窗 -->
    <PopMenu
      v-if="widthMenuRect"
      :anchor-rect="widthMenuRect"
      menu-class="width-pop-menu"
      @close="widthMenuRect = null"
    >
      <div class="width-picker">
        <div class="between width-picker-head">
          <span>聊天区域宽度</span>
          <span class="width-picker-val">{{ currentWidthOption.label }} · {{ currentWidthDisplay }} ({{ computedChatWidthPx }}px)</span>
        </div>
        <div
          ref="widthTrackEl"
          class="width-track"
          role="slider"
          tabindex="0"
          aria-label="聊天区域宽度"
          :aria-valuemin="0"
          :aria-valuemax="WIDTH_OPTIONS.length - 1"
          :aria-valuenow="widthIndex"
          :aria-valuetext="currentWidthOption.label"
          @pointerdown="onWidthTrackDown"
          @keydown="onWidthTrackKey"
        >
          <div class="width-rail">
            <div class="width-fill" :style="{ width: widthFillPercent + '%' }"></div>
          </div>
          <div class="width-stops">
            <button
              v-for="(opt, idx) in WIDTH_OPTIONS"
              :key="opt.id"
              type="button"
              class="width-stop"
              :class="{ 'is-active': idx === widthIndex, 'is-passed': idx < widthIndex }"
              :title="`${opt.label} (${Math.round(opt.ratio * 100)}%)`"
              :aria-label="opt.label"
              @click.stop="setWidthIndex(idx)"
            >
              <span class="width-dot"></span>
            </button>
          </div>
        </div>
        <div class="width-labels">
          <button
            v-for="(opt, idx) in WIDTH_OPTIONS"
            :key="opt.id"
            type="button"
            class="width-label-btn"
            :class="{ 'is-active': idx === widthIndex }"
            @click="setWidthIndex(idx)"
          >{{ opt.label }}</button>
        </div>
      </div>
    </PopMenu>

    <!-- 助手选择菜单 -->
    <PopMenu
      v-if="agentMenuRect"
      :title="state.activeChat ? '切换助手将新建对话' : '选择助手'"
      :anchor-rect="agentMenuRect"
      @close="agentMenuRect = null"
    >
      <button
        v-for="a in state.agents"
        :key="a.id"
        class="item"
        @click="pickAgent(a)"
      >
        <AgentFace :name="a.icon" />
        <span class="grow">
          {{ a.name }}
          <small>{{ getModelLabel(a.providerId, a.modelId) }}</small>
        </span>
        <span v-if="a.id === (state.activeChat?.agentId || state.selectedAgentId)" class="check">
          <Icon name="check" :size="17" />
        </span>
      </button>
      <div class="line"></div>
      <button
        class="item"
        @click="agentMenuRect = null; emit('open-agent-editor', null)"
      >
        <Icon name="plus" :size="19" />
        <span class="grow">添加助手</span>
      </button>
      <button
        class="item"
        @click="agentMenuRect = null; state.settingsTab = 'agents'; state.settingsOpen = true"
      >
        <Icon name="settings" :size="19" />
        <span class="grow">管理助手</span>
      </button>
    </PopMenu>

    <!-- 模型选择菜单（简洁列表、悬浮显示详情、二级菜单配置思考深度） -->
    <PopMenu
      v-if="modelMenuRect"
      :title="modelMenuView === 'reasoning' ? '' : '选择模型'"
      menu-class="model-pop-menu"
      :anchor-rect="modelMenuRect"
      @close="closeModelMenu"
      @scroll="onModelLeave"
    >
      <!-- 移动端二级菜单视图：思考深度 -->
      <template v-if="isMobileModelSheet && modelMenuView === 'reasoning'">
        <button class="item submenu-back" @click="modelMenuView = 'models'">
          <Icon name="back" :size="17" />
          <span class="grow">思考深度</span>
        </button>
        <div class="line"></div>
        <button
          v-for="opt in reasoningEffortOptions"
          :key="opt.value || 'default'"
          class="item model-item"
          @click="pickReasoningEffort(opt.value)"
        >
          <span class="grow">{{ opt.label }}</span>
          <span v-if="state.selectedReasoningEffort === opt.value" class="check">
            <Icon name="check" :size="16" />
          </span>
        </button>
      </template>

      <!-- 主模型列表 -->
      <template v-else>
        <template v-for="p in state.providers" :key="p.id">
          <template v-if="p.models && p.models.length">
            <div class="menuTitle model-group-title">{{ p.name }}</div>
            <button
              v-for="m in p.models"
              :key="`${p.id}::${m.modelId}`"
              class="item model-item"
              :class="{ 'is-selected': isCurrentModelItem(p.id, m.modelId) }"
              @mouseenter="onModelHover($event, m, p)"
              @mouseleave="onModelLeave"
              @focus="onModelHover($event, m, p)"
              @blur="onModelLeave"
              @click="pickModel({ ...m, providerName: p.name })"
            >
              <span class="grow ell">{{ m.modelId }}</span>
              <span
                v-if="isCurrentModelItem(p.id, m.modelId)"
                class="check"
              >
                <Icon name="check" :size="16" />
              </span>
            </button>
          </template>
        </template>
        <div v-if="!allModels.length" class="notice">尚未配置任何模型，请先添加上游与模型。</div>

        <template v-if="currentModel && currentModel.supportsReasoning !== false">
          <div class="line"></div>
          <button
            class="item model-item submenu-trigger"
            :class="{ 'is-open': reasoningSubmenuOpen }"
            aria-haspopup="menu"
            :aria-expanded="reasoningSubmenuOpen"
            @mouseenter="onReasoningTriggerEnter"
            @mouseleave="scheduleCloseSubmenu"
            @click="onReasoningTriggerClick"
          >
            <Icon name="bulb" :size="17" />
            <span class="grow">思考深度</span>
            <small class="submenu-value">{{ reasoningEffortLabels[state.selectedReasoningEffort] || '默认' }}</small>
            <Icon name="right" :size="15" />
          </button>
        </template>
      </template>

      <template #overlay>
        <!-- 桌面端鼠标悬浮模型详情卡片 -->
        <div
          v-if="hoveredModelInfo && !reasoningSubmenuOpen && !isMobileModelSheet"
          ref="modelTooltipEl"
          class="model-tooltip"
          :style="{ left: `${modelTooltipPos.left}px`, top: `${modelTooltipPos.top}px` }"
          role="tooltip"
        >
          <div class="model-tooltip-title">
            {{ hoveredModelInfo.model.displayName || hoveredModelInfo.model.modelId }}
          </div>
          <div
            v-if="hoveredModelInfo.model.displayName && hoveredModelInfo.model.displayName !== hoveredModelInfo.model.modelId"
            class="model-tooltip-meta"
          >
            ID：{{ hoveredModelInfo.model.modelId }}
          </div>
          <div class="model-tooltip-meta">
            上游：{{ hoveredModelInfo.provider.name }}
          </div>
          <div class="chips model-tooltip-chips">
            <span class="chip on">文本</span>
            <span class="chip" :class="hoveredModelInfo.model.supportsVision ? 'on' : 'is-off'">
              图片
            </span>
            <span class="chip" :class="hoveredModelInfo.model.supportsTools ? 'on' : 'is-off'">
              工具
            </span>
            <span class="chip" :class="hoveredModelInfo.model.supportsReasoning !== false ? 'on' : 'is-off'">
              思考
            </span>
          </div>
          <div
            v-if="
              isCurrentModelItem(hoveredModelInfo.provider.id, hoveredModelInfo.model.modelId) &&
              hoveredModelInfo.model.supportsReasoning !== false
            "
            class="model-tooltip-meta"
          >
            思考深度：{{ reasoningEffortLabels[state.selectedReasoningEffort] || '默认' }}
          </div>
        </div>

        <!-- 桌面端思考深度二级菜单 -->
        <div
          v-if="reasoningSubmenuOpen && !isMobileModelSheet"
          ref="reasoningSubmenuEl"
          class="pop-menu pop-submenu"
          :style="{ left: `${reasoningSubmenuPos.left}px`, top: `${reasoningSubmenuPos.top}px` }"
          role="menu"
          aria-label="思考深度"
          @click.stop
          @mouseenter="cancelCloseSubmenu"
          @mouseleave="scheduleCloseSubmenu"
        >
          <div class="menuTitle">思考深度</div>
          <button
            v-for="opt in reasoningEffortOptions"
            :key="opt.value || 'default'"
            class="item model-item"
            :class="{ 'is-selected': state.selectedReasoningEffort === opt.value }"
            @click="pickReasoningEffort(opt.value)"
          >
            <span class="grow">{{ opt.label }}</span>
            <span v-if="state.selectedReasoningEffort === opt.value" class="check">
              <Icon name="check" :size="16" />
            </span>
          </button>
        </div>
      </template>
    </PopMenu>

    <!-- 工具菜单 -->
    <PopMenu
      v-if="toolMenuRect"
      :title="`工具 · ${policyLabels[selectedAgent?.webPolicy] || '手动确认'}`"
      :anchor-rect="toolMenuRect"
      @close="toolMenuRect = null"
    >
      <div v-if="currentModel && !currentModel.supportsTools" class="notice warn">
        当前模型不支持工具，请切换模型。
      </div>
      <template v-else-if="activeAgentTools.length">
        <button
          v-for="t in activeAgentTools"
          :key="t.id"
          class="item"
          @click="toolMenuRect = null; fillIdea(`请使用「${t.toolName}」：`)"
        >
          <Icon name="tools" :size="19" />
          <span class="grow">
            {{ t.toolName }}
            <small>{{ t.serviceName }}{{ t.description ? ` · ${t.description}` : '' }}</small>
          </span>
        </button>
      </template>
      <div v-else class="notice">当前助手没有已授权的工具</div>
      <div class="line"></div>
      <button
        v-if="selectedAgent"
        class="item"
        @click="toolMenuRect = null; emit('open-agent-editor', selectedAgent)"
      >
        <Icon name="bot" :size="19" />
        <span class="grow">编辑助手授权</span>
      </button>
      <button
        class="item"
        @click="toolMenuRect = null; state.settingsTab = 'mcp'; state.settingsOpen = true"
      >
        <Icon name="settings" :size="19" />
        <span class="grow">管理 MCP 服务</span>
      </button>
    </PopMenu>
  </main>
</template>

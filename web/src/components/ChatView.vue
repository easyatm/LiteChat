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
  toggleTheme,
} from '../lib/store.js';

const emit = defineEmits(['rename-chat', 'open-agent-editor']);

const messagesEl = ref(null);
const draftEl = ref(null);
const dockEl = ref(null);
const fileInputEl = ref(null);
const jumpVisible = ref(false);
const dockHeight = ref(150);

// 弹窗菜单锚点
const agentMenuRect = ref(null);
const modelMenuRect = ref(null);
const toolMenuRect = ref(null);
const moreMenuRect = ref(null);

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

function handleDraftKeydown(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !window.matchMedia('(pointer: coarse)').matches) {
    e.preventDefault();
    if (!isActiveBusy.value) handleSendClick();
  }
}

function handleSendClick() {
  if (isActiveBusy.value) {
    stopGeneration();
    return;
  }
  stopVoice();
  sendWsMessage(state.draftText);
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

function handleDeleteActiveChat() {
  moreMenuRect.value = null;
  const chat = state.activeChat;
  if (!chat) return;
  openConfirm({
    title: '删除对话',
    message: chat.projectId ? `删除「${chat.title}」及其消息？保留项目文件和时间线。` : `删除「${chat.title}」及其消息和工作文件夹（${chat.fileCount || 0} 个文件）？此操作无法撤销。`,
    confirmText: '删除',
    danger: true,
    onConfirm: async () => {
      try {
        await apiRequest(`/api/chats/${chat.id}`, { method: 'DELETE' });
        state.chats = state.chats.filter((c) => c.id !== chat.id);
        delete state.draftsMap[chat.id];
        startNewChat();
        showToast('对话已删除');
      } catch (err) {
        showToast(err.message || '删除对话失败');
      }
    },
  });
}

let resizeObserver = null;
onMounted(() => {
  if (dockEl.value && window.ResizeObserver) {
    resizeObserver = new ResizeObserver(() => {
      dockHeight.value = dockEl.value?.offsetHeight || 150;
      updateScroll();
    });
    resizeObserver.observe(dockEl.value);
  }
});

onBeforeUnmount(() => {
  cancelCloseSubmenu();
  stopVoice();
  resizeObserver?.disconnect();
});
async function toggleTemplate() {
  moreMenuRect.value = null;
  if (state.templateVersion) { state.templateVersion = ''; return; }
  const agent = selectedAgent.value;
  try {
    const data = await apiRequest(`/api/settings/agents/${agent.id}/template`);
    if (!data.entries.length) return showToast('当前助手未配置模板');
    if (selectedAgent.value?.id === agent.id && confirm(`首次发送时导入以下文件？\n${data.entries.map(item => item.path).join('\n')}`)) state.templateVersion = data.version;
  } catch (error) { showToast(error.message); }
}
watch(() => state.selectedAgentId, () => { state.templateVersion = ''; });
</script>

<template>
  <main :class="{ welcome: isWelcome }" :style="{ '--box': `${dockHeight}px` }">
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
          v-if="state.activeChatId"
          id="chatFiles"
          class="ico"
          aria-label="对话文件"
          title="对话文件"
          @click="openLibrary({ conversationId: state.activeChatId })"
        >
          <Icon name="folder" :size="21" />
        </button>
        <button
          id="theme"
          class="ico"
          :aria-label="state.theme === 'dark' ? '切换浅色模式' : '切换深色模式'"
          :title="state.theme === 'dark' ? '切换浅色模式' : '切换深色模式'"
          @click="toggleTheme"
        >
          <Icon :name="state.theme === 'dark' ? 'sun' : 'moon'" :size="21" />
        </button>
        <button
          class="ico mobile"
          aria-label="新建对话"
          title="新建对话"
          @click="startNewChat"
        >
          <Icon name="edit" :size="21" />
        </button>
        <button
          class="ico"
          aria-label="更多操作"
          title="更多操作"
          @click="moreMenuRect = $event.currentTarget.getBoundingClientRect()"
        >
          <Icon name="more" :size="21" />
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
              <div
                v-if="shouldRenderUsageBar(msg, idx)"
                class="usage"
                aria-label="对应回复的 Token 用量"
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
                <span v-if="msg.status === 'running' && !msg.text && !msg.toolCalls?.length" class="muted">正在思考…</span>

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

    <footer class="note">AI 可能会犯错，请核实重要信息。</footer>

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

    <!-- 更多菜单 -->
    <PopMenu
      v-if="moreMenuRect"
      :title="state.activeChat ? '当前对话' : state.project?.name || '个人空间'"
      :anchor-rect="moreMenuRect"
      @close="moreMenuRect = null"
    >
      <button v-if="!state.project && !state.activeChat && selectedAgent" class="item" @click="toggleTemplate"><Icon name="file" />{{ state.templateVersion?'取消导入模板':'使用助手模板' }}</button>
      <template v-if="state.activeChat">
        <button
          class="item"
          @click="moreMenuRect = null; openLibrary({ conversationId: state.activeChat.id })"
        >
          <Icon name="folder" :size="19" />
          <span class="grow">对话文件</span>
        </button>
        <button
          class="item"
          @click="moreMenuRect = null; emit('rename-chat', state.activeChat)"
        >
          <Icon name="pen" :size="19" />
          <span class="grow">重命名</span>
        </button>
        <button class="item delete" @click="handleDeleteActiveChat">
          <Icon name="trash" :size="19" />
          <span class="grow">删除对话</span>
        </button>
        <div class="line"></div>
      </template>
      <button class="item" @click="moreMenuRect = null; toggleTheme()">
        <Icon :name="state.theme === 'dark' ? 'sun' : 'moon'" :size="19" />
        <span class="grow">{{ state.theme === 'dark' ? '浅色模式' : '深色模式' }}</span>
      </button>
      <button
        class="item"
        @click="moreMenuRect = null; state.settingsTab = 'models'; state.settingsOpen = true"
      >
        <Icon name="settings" :size="19" />
        <span class="grow">设置</span>
      </button>
      <button class="item" @click="moreMenuRect = null; state.installOpen = true">
        <Icon name="download" :size="19" />
        <span class="grow">安装到主屏幕</span>
      </button>
      <button class="item" @click="moreMenuRect = null; openLibrary()">
        <Icon name="folder" :size="19" />
        <span class="grow">资料空间</span>
      </button>
      <button class="item" @click="moreMenuRect = null; state.aboutOpen = true">
        <Icon name="info" :size="19" />
        <span class="grow">关于 LiteChat</span>
      </button>
    </PopMenu>
  </main>
</template>

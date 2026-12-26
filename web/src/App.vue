<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ChatView from './components/ChatView.vue';
import FileWorkspace from './components/Workbench.vue';
import Icon from './components/Icon.vue';
import LoginView from './components/LoginView.vue';
import SearchModal from './components/SearchModal.vue';
import SettingsModal from './components/SettingsModal.vue';
import Sidebar from './components/Sidebar.vue';
import ProjectDialog from './components/ProjectDialog.vue';
import { apiRequest } from './lib/api.js';
import { formatFileSize } from './lib/format.js';
import { brandLogoSvg } from './lib/icons.js';
import {
  bootstrapApp,
  closeConfirm,
  showToast,
  state,
} from './lib/store.js';

const settingsRef = ref(null);
const renameModal = ref(null); // { chat, title, error }
const draftTextPreview = ref('');

function openRenameChat(chat) {
  renameModal.value = { chat, title: chat.title, error: '' };
}

async function submitRename() {
  const rm = renameModal.value;
  if (!rm) return;
  const title = rm.title.trim();
  if (!title) {
    rm.error = '请输入对话标题';
    return;
  }
  try {
    const res = await apiRequest(`/api/chats/${rm.chat.id}`, {
      method: 'PATCH',
      body: { title },
    });
    const idx = state.chats.findIndex((c) => c.id === rm.chat.id);
    if (idx >= 0) state.chats[idx] = { ...state.chats[idx], ...res.conversation };
    if (state.activeChatId === rm.chat.id) {
      state.activeChat = { ...state.activeChat, ...res.conversation };
    }
    renameModal.value = null;
    showToast('已重命名');
  } catch (err) {
    rm.error = err.message || '重命名失败';
  }
}

async function handleOpenAgentEditor(agent) {
  state.settingsTab = 'agents';
  state.settingsOpen = true;
  await nextTick();
  settingsRef.value?.openAgentEditor(agent || null);
}

async function openDraftTextIfNeeded() {
  const file = state.draftPreview;
  if (!file || file.isImage) {
    draftTextPreview.value = '';
    return;
  }
  try {
    const res = await fetch(`/api/files/drafts/${file.id}`, { credentials: 'same-origin' });
    draftTextPreview.value = res.ok ? await res.text() : '（无法读取）';
  } catch {
    draftTextPreview.value = '（读取失败）';
  }
}

function closeDraftPreview() {
  state.draftPreview = null;
  draftTextPreview.value = '';
}

function handleGlobalKeydown(e) {
  if (!state.authenticated) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!state.libraryOpen && !state.project) {
      state.searchOpen = true;
    } else {
      state.fileRequest = { search: true };
    }
  }
}

// 监听 draftPreview 变化时拉取草稿文本
watch(() => state.draftPreview, () => {
  openDraftTextIfNeeded();
});

onMounted(() => {
  bootstrapApp();
  window.addEventListener('keydown', handleGlobalKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalKeydown);
});
</script>

<template>
  <div v-if="!state.initialized" style="display:grid;place-items:center;height:100dvh;color:var(--muted)">
    正在加载 LiteChat…
  </div>

  <div v-else-if="state.serverUnreachable" class="login-page">
    <div class="loginCard stack">
      <div class="brandName">
        <span v-html="brandLogoSvg"></span>
        LiteChat
      </div>
      <h2>暂时无法连接服务</h2>
      <p class="info">后端服务可能已停止或正在重启，请确认服务已启动后重试。</p>
      <button class="primary" @click="bootstrapApp">重试连接</button>
    </div>
  </div>

  <LoginView v-else-if="!state.authenticated" />

  <div
    v-else
    id="app"
    :class="{
      collapsed: state.sidebarCollapsed,
      drawer: state.drawerOpen,
      browsing: state.libraryOpen,
      coding: !!state.project,
    }"
  >
    <button
      id="veil"
      aria-label="关闭历史栏"
      @click="state.drawerOpen = false"
    ></button>

    <Sidebar v-if="!state.project" @rename-chat="openRenameChat" />

    <ChatView v-if="!state.project"
      @rename-chat="openRenameChat"
      @open-agent-editor="handleOpenAgentEditor"
    />

    <FileWorkspace v-if="state.project || state.libraryOpen" :key="state.project?.id || 'library'">
      <ChatView v-if="state.project" @rename-chat="openRenameChat" @open-agent-editor="handleOpenAgentEditor" />
    </FileWorkspace>
    <ProjectDialog v-if="state.projectDialog" />

    <!-- 搜索弹窗 -->
    <SearchModal v-if="state.searchOpen" @close="state.searchOpen = false" />

    <!-- 五组设置弹窗 -->
    <SettingsModal
      v-if="state.settingsOpen"
      ref="settingsRef"
      @close="state.settingsOpen = false"
    />

    <!-- 重命名对话弹窗 -->
    <div v-if="renameModal" class="modal-overlay" @click.self="renameModal = null">
      <div class="modal-card" role="dialog" aria-label="重命名对话">
        <div class="dhead">
          <h2>重命名对话</h2>
          <button class="ico" aria-label="关闭" @click="renameModal = null"><Icon name="close" :size="18" /></button>
        </div>
        <div class="body stack">
          <div class="field">
            <label>对话标题</label>
            <input
              v-model="renameModal.title"
              class="input"
              maxlength="60"
              @keydown.enter="submitRename"
            />
            <span v-if="renameModal.error" class="error">{{ renameModal.error }}</span>
          </div>
        </div>
        <div class="dfoot">
          <button class="btn" @click="renameModal = null">取消</button>
          <button class="primary" @click="submitRename">保存</button>
        </div>
      </div>
    </div>

    <!-- 未发送草稿附件预览弹窗 -->
    <div v-if="state.draftPreview" class="modal-overlay" @click.self="closeDraftPreview">
      <div class="modal-card filePreview" role="dialog" :aria-label="state.draftPreview.name">
        <div class="dhead">
          <h2 class="ell">{{ state.draftPreview.name }}</h2>
          <button class="ico" aria-label="关闭" @click="closeDraftPreview"><Icon name="close" :size="18" /></button>
        </div>
        <div class="body stack">
          <div class="info">尚未发送 · {{ formatFileSize(state.draftPreview.sizeBytes) }}</div>
          <img
            v-if="state.draftPreview.isImage"
            :src="`/api/files/drafts/${state.draftPreview.id}`"
            :alt="state.draftPreview.name"
          />
          <pre v-else>{{ draftTextPreview || '（空文件）' }}</pre>
          <a
            class="primary"
            :href="`/api/files/drafts/${state.draftPreview.id}?download=1`"
            :download="state.draftPreview.name"
            style="display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;border-radius:7px;text-decoration:none"
          >
            <Icon name="download" :size="17" />下载
          </a>
        </div>
      </div>
    </div>

    <!-- 通用确认框 -->
    <div v-if="state.confirmDialog" class="modal-overlay" style="z-index:50" @click.self="closeConfirm">
      <div class="modal-card" role="dialog" :aria-label="state.confirmDialog.title">
        <div class="dhead">
          <h2>{{ state.confirmDialog.title }}</h2>
          <button class="ico" aria-label="关闭" @click="closeConfirm"><Icon name="close" :size="18" /></button>
        </div>
        <div class="body stack">
          <p style="white-space:pre-line">{{ state.confirmDialog.message }}</p>
        </div>
        <div class="dfoot">
          <button class="btn" @click="closeConfirm">取消</button>
          <button
            :class="state.confirmDialog.danger ? 'destruct' : 'primary'"
            @click="() => { const fn = state.confirmDialog.onConfirm; closeConfirm(); fn?.(); }"
          >
            {{ state.confirmDialog.confirmText }}
          </button>
        </div>
      </div>
    </div>

    <!-- 安装到主屏幕指南 -->
    <div v-if="state.installOpen" class="modal-overlay" @click.self="state.installOpen = false">
      <div class="modal-card" role="dialog" aria-label="安装到主屏幕">
        <div class="dhead">
          <h2>安装到主屏幕</h2>
          <button class="ico" aria-label="关闭" @click="state.installOpen = false"><Icon name="close" :size="18" /></button>
        </div>
        <div class="body stack">
          <div class="brandName"><span v-html="brandLogoSvg"></span>LiteChat</div>
          <b>iPhone / iPad</b>
          <p>使用 Safari 打开站点，轻点「分享」→「添加到主屏幕」→「添加」。</p>
          <b>Android / 桌面浏览器</b>
          <p>打开浏览器菜单，选择「安装应用」或「添加到主屏幕」。</p>
          <div class="notice warn">
            完整 PWA 安装、Service Worker 与浏览器语音能力需要设备信任的 HTTPS 安全上下文。离线时不缓存对话或私有文件，也不会自动提交消息。
          </div>
        </div>
      </div>
    </div>

    <!-- 关于 LiteChat -->
    <div v-if="state.aboutOpen" class="modal-overlay" @click.self="state.aboutOpen = false">
      <div class="modal-card" role="dialog" aria-label="关于 LiteChat">
        <div class="dhead">
          <h2>关于 LiteChat</h2>
          <button class="ico" aria-label="关闭" @click="state.aboutOpen = false"><Icon name="close" :size="18" /></button>
        </div>
        <div class="body stack">
          <div class="brandName"><span v-html="brandLogoSvg"></span>LiteChat</div>
          <p>个人自用单账号 AI 对话空间（网页 / PWA + Siri 快捷指令）。</p>
          <p class="info">
            网页与快捷指令共用助手、模型、MCP 工具与 SQLite 历史，但认证凭据、交互方式与工具执行策略严格隔离。
          </p>
        </div>
      </div>
    </div>
  </div>

  <!-- Toast 提示 -->
  <div v-if="state.toastText" class="toast" role="status">{{ state.toastText }}</div>
</template>

<script setup>
import { computed, ref } from 'vue';
import Icon from './Icon.vue';
import PopMenu from './PopMenu.vue';
import { apiRequest } from '../lib/api.js';
import { dayLabels, getDayBucket } from '../lib/format.js';
import { brandLogoSvg } from '../lib/icons.js';
import {
  disconnectSocket,
  openConfirm,
  openConversation,
  openLibrary,
  showToast,
  startNewChat,
  switchProject,
  state,
  toggleTheme,
} from '../lib/store.js';

const emit = defineEmits(['rename-chat']);

const chatMenuState = ref(null); // { chat, rect }
const accountMenuRect = ref(null);
const views = [
  { id: 'projects', name: '项目', icon: 'nodes' },
  { id: 'web', name: '聊天', icon: 'chat' },
  { id: 'siri', name: 'Siri', icon: 'wave' },
];
const projectView = computed(() => state.sourceFilter === 'projects');
const createLabel = computed(() => projectView.value ? '新建项目' : '新建聊天');
function createItem() {
  if (projectView.value) state.projectDialog = {};
  else startNewChat();
}

const groupedChats = computed(() => {
  const visible = state.chats.filter((c) => c.source === state.sourceFilter);
  return dayLabels
    .map((label, day) => ({
      label,
      items: visible.filter((c) => getDayBucket(c.updatedAt || c.createdAt) === day),
    }))
    .filter((g) => g.items.length > 0);
});

function collapseSidebar() {
  if (window.matchMedia('(max-width: 850px)').matches) {
    state.drawerOpen = false;
  } else {
    state.sidebarCollapsed = true;
  }
}

function openChatMenu(chat, event) {
  chatMenuState.value = {
    chat,
    rect: event.currentTarget.getBoundingClientRect(),
  };
}

function openAccountMenu(event) {
  accountMenuRect.value = event.currentTarget.getBoundingClientRect();
}

function handleDeleteChat(chat) {
  chatMenuState.value = null;
  openConfirm({
    title: '删除对话',
    message: `删除「${chat.title}」及其消息和工作文件夹（${chat.fileCount || 0} 个文件）？此操作无法撤销。`,
    confirmText: '删除',
    danger: true,
    onConfirm: async () => {
      try {
        const res = await apiRequest(`/api/chats/${chat.id}`, { method: 'DELETE' });
        state.chats = state.chats.filter((c) => c.id !== chat.id);
        delete state.draftsMap[chat.id];
        if (state.activeChatId === chat.id) {
          startNewChat();
        }
        if (res?.warning) {
          showToast(res.warning);
        } else {
          showToast('对话已删除');
        }
      } catch (err) {
        showToast(err.message || '删除对话失败');
      }
    },
  });
}

async function handleLogout() {
  accountMenuRect.value = null;
  try {
    await apiRequest('/api/auth/logout', { method: 'POST' });
    disconnectSocket();
    state.authenticated = false;
    state.accessMode = '未登录';
  } catch (err) {
    showToast(err.message || '退出失败');
  }
}
</script>

<template>
  <aside aria-label="会话历史">
    <div class="brand between">
      <div class="brandName" id="brand">
        <span v-html="brandLogoSvg"></span>
        LiteChat
      </div>
      <button
        class="ico"
        aria-label="搜索对话"
        title="搜索对话"
        aria-keyshortcuts="Control+k Meta+k"
        @click="state.searchOpen = true"
      >
        <Icon name="search" :size="21" />
      </button>
      <button
        class="ico"
        aria-label="收起历史栏"
        title="收起历史栏"
        @click="collapseSidebar"
      >
        <Icon name="panel" :size="21" />
      </button>
    </div>

    <button class="libraryLink" @click="openLibrary()">
      <Icon name="folder" :size="20" />
      资料空间
    </button>

    <div class="history-controls">
      <nav class="tabs" id="tabs" aria-label="侧栏视图">
        <button v-for="view in views" :key="view.id" :aria-label="view.name" :aria-pressed="state.sourceFilter === view.id" @click="state.sourceFilter = view.id">
          <Icon :name="view.icon" :size="20" />
        </button>
      </nav>
      <button v-if="state.sourceFilter !== 'siri'" class="history-create" :aria-label="createLabel" @click="createItem">
        <Icon name="plus" :size="20" />
      </button>
    </div>

    <div id="history">
      <template v-if="projectView">
        <div v-for="project in state.projects" :key="project.id" class="hist">
          <button class="open" @click="switchProject(project).catch(err => showToast(err.message))"><Icon name="folder" :size="17" /><span class="ell">{{ project.name }}</span></button>
          <button
            class="ico"
            title="项目设置"
            :aria-label="`管理 ${project.name}`"
            @click="state.openProjectSettingsId = project.id; switchProject(project).catch(err => showToast(err.message))"
          ><Icon name="more" /></button>
        </div>
        <div v-if="!state.projects.length" class="empty">暂无项目</div>
      </template>
      <template v-else-if="groupedChats.length > 0">
        <template v-for="group in groupedChats" :key="group.label">
          <div class="day">{{ group.label }}</div>
          <div
            v-for="chat in group.items"
            :key="chat.id"
            class="hist"
            :class="{ current: state.activeChatId === chat.id }"
          >
            <button
              class="open"
              :title="`${chat.source === 'siri' ? 'Siri' : '聊天'} · ${chat.title}`"
              @click="openConversation(chat.id)"
            >
              <Icon :name="chat.source === 'siri' ? 'wave' : 'chat'" :size="17" />
              <span class="ell">{{ chat.title }}</span>
              <Icon v-if="chat.agentDeleted" name="lock" :size="13" />
            </button>
            <button
              class="ico opt"
              :aria-label="`管理 ${chat.title}`"
              :title="`管理 ${chat.title}`"
              @click="openChatMenu(chat, $event)"
            >
              <Icon name="more" :size="18" />
            </button>
          </div>
        </template>
      </template>
      <div v-else class="empty">暂无对话</div>
    </div>

    <div class="profile between">
      <button
        class="row grow"
        aria-label="个人空间菜单"
        @click="openAccountMenu"
      >
        <svg
          class="avatar"
          width="36"
          height="36"
          viewBox="0 0 36 36"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
        >
          <circle cx="18" cy="13.5" r="4.5" />
          <path d="M9.5 27a8.5 7 0 0 1 17 0" />
        </svg>
        <span>
          <b>个人空间</b>
          <span class="small">
            <i class="pin" :class="{ off: !state.online }"></i>
            {{ state.online ? state.accessMode : '离线' }}
          </span>
        </span>
      </button>
      <button
        class="ico"
        aria-label="设置"
        title="设置"
        @click="state.settingsTab = 'models'; state.settingsOpen = true"
      >
        <Icon name="settings" :size="21" />
      </button>
    </div>

    <PopMenu
      v-if="chatMenuState"
      title="管理会话"
      :anchor-rect="chatMenuState.rect"
      @close="chatMenuState = null"
    >
      <button
        class="item"
        @click="openLibrary({ conversationId: chatMenuState.chat.id }); chatMenuState = null"
      >
        <Icon name="folder" :size="19" />
        <span class="grow">对话文件</span>
      </button>
      <button
        class="item"
        @click="emit('rename-chat', chatMenuState.chat); chatMenuState = null"
      >
        <Icon name="pen" :size="19" />
        <span class="grow">重命名</span>
      </button>
      <button
        class="item delete"
        @click="handleDeleteChat(chatMenuState.chat)"
      >
        <Icon name="trash" :size="19" />
        <span class="grow">删除对话</span>
      </button>
    </PopMenu>

    <PopMenu
      v-if="accountMenuRect"
      title="个人空间"
      :anchor-rect="accountMenuRect"
      @close="accountMenuRect = null"
    >
      <button
        class="item"
        @click="state.settingsTab = 'models'; state.settingsOpen = true; accountMenuRect = null"
      >
        <Icon name="settings" :size="19" />
        <span class="grow">设置</span>
      </button>
      <button
        class="item"
        @click="state.settingsTab = 'security'; state.settingsOpen = true; accountMenuRect = null"
      >
        <Icon name="lock" :size="19" />
        <span class="grow">访问安全</span>
      </button>
      <button
        type="button"
        class="item theme-switch-item"
        role="switch"
        :aria-checked="state.theme === 'dark' ? 'true' : 'false'"
        @click="toggleTheme"
      >
        <Icon :name="state.theme === 'dark' ? 'moon' : 'sun'" :size="19" />
        <span class="grow">深色模式</span>
        <span class="switch-track" :class="{ 'is-on': state.theme === 'dark' }" aria-hidden="true">
          <span class="switch-thumb"></span>
        </span>
      </button>
      <button
        v-if="!state.trustedLan"
        class="item"
        @click="handleLogout"
      >
        <Icon name="exit" :size="19" />
        <span class="grow">退出登录</span>
      </button>
    </PopMenu>
  </aside>
</template>

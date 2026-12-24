<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from './Icon.vue';
import { apiRequest } from '../lib/api.js';
import { formatFileSize, originLabels } from '../lib/format.js';
import { parseMarkdownBlocks, tryParseSimpleCsv } from '../lib/markdown.js';
import { closeLibrary, openConversation, showToast, state } from '../lib/store.js';

const searchQuery = ref('');
const flatMode = ref(false);
const loading = ref(false);
const folders = ref([]);
const files = ref([]);
const selectedFileId = ref('');
const textContent = ref('');
const textLoading = ref(false);
const textError = ref('');

// 保存树节点展开状态（切换文档不重置展开与滚动）
const expandedConvIds = ref(new Set());
const expandedOriginKeys = ref(new Set());
let searchTimer = null;

const scopeTitle = computed(() => (state.libraryScopeConvId ? '对话文件' : '资料空间'));
const selectedFile = computed(() => files.value.find((f) => f.id === selectedFileId.value) || null);

const groupedTree = computed(() => {
  const byConv = new Map();
  for (const f of files.value) {
    if (!byConv.has(f.conversationId)) {
      byConv.set(f.conversationId, { upload: [], output: [], tool: [] });
    }
    byConv.get(f.conversationId)[f.origin]?.push(f);
  }
  return folders.value.map((folder) => {
    const groups = byConv.get(folder.id) || { upload: [], output: [], tool: [] };
    return {
      folder,
      origins: ['upload', 'output', 'tool'].map((origin) => ({
        origin,
        label: originLabels[origin],
        items: groups[origin] || [],
      })),
    };
  });
});

const parsedMarkdown = computed(() => {
  const f = selectedFile.value;
  if (!f || f.isImage || !/\.md$/i.test(f.name) || textContent.value.length >= 64000) return null;
  return parseMarkdownBlocks(textContent.value);
});

const parsedCsv = computed(() => {
  const f = selectedFile.value;
  if (!f || f.isImage || !/\.csv$/i.test(f.name)) return null;
  return tryParseSimpleCsv(textContent.value);
});

async function loadFiles() {
  loading.value = true;
  try {
    const params = new URLSearchParams();
    if (state.libraryScopeConvId) params.set('conversation_id', state.libraryScopeConvId);
    if (searchQuery.value.trim()) params.set('q', searchQuery.value.trim());
    const res = await apiRequest(`/api/files?${params.toString()}`);
    folders.value = res.folders || [];
    files.value = res.files || [];

    // 决定初始选中文件
    const target = state.libraryTargetFileId || selectedFileId.value;
    if (target && files.value.some((f) => f.id === target)) {
      selectedFileId.value = target;
    } else if (files.value.length > 0) {
      selectedFileId.value = files.value[0].id;
    } else {
      selectedFileId.value = '';
    }
    state.libraryTargetFileId = '';

    // 默认展开当前范围或选中文件所在分支
    if (state.libraryScopeConvId) {
      expandedConvIds.value.add(state.libraryScopeConvId);
    }
    if (selectedFile.value) {
      expandedConvIds.value.add(selectedFile.value.conversationId);
      expandedOriginKeys.value.add(`${selectedFile.value.conversationId}:${selectedFile.value.origin}`);
    } else if (folders.value.length > 0 && expandedConvIds.value.size === 0) {
      expandedConvIds.value.add(folders.value[0].id);
    }
  } catch (err) {
    showToast(err.message || '加载文件列表失败');
  } finally {
    loading.value = false;
  }
}

async function loadSelectedFileContent(file) {
  if (!file || file.isImage) {
    textContent.value = '';
    textError.value = '';
    return;
  }
  textLoading.value = true;
  textError.value = '';
  try {
    const res = await fetch(`/api/files/${file.id}`, { credentials: 'same-origin' });
    if (!res.ok) {
      textError.value = '无法读取文件内容';
      textContent.value = '';
      return;
    }
    textContent.value = await res.text();
  } catch {
    textError.value = '读取文件失败';
    textContent.value = '';
  } finally {
    textLoading.value = false;
  }
}

watch(selectedFile, (file) => {
  loadSelectedFileContent(file);
});

watch(searchQuery, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadFiles, 200);
});

watch(() => state.libraryScopeConvId, () => {
  loadFiles();
});

function selectNode(file) {
  selectedFileId.value = file.id;
  state.libraryReading = true;
}

function toggleScope() {
  if (state.libraryScopeConvId) {
    state.libraryScopeConvId = '';
  } else if (selectedFile.value) {
    state.libraryScopeConvId = selectedFile.value.conversationId;
  }
}

function onConvToggle(convId, event) {
  if (event.target.open) expandedConvIds.value.add(convId);
  else expandedConvIds.value.delete(convId);
}

function onOriginToggle(key, event) {
  if (event.target.open) expandedOriginKeys.value.add(key);
  else expandedOriginKeys.value.delete(key);
}

async function locateMessage() {
  const f = selectedFile.value;
  if (!f) return;
  closeLibrary();
  if (state.activeChatId !== f.conversationId) {
    await openConversation(f.conversationId);
  }
  await nextTick();
  if (f.messageId) {
    const el = document.getElementById(f.messageId);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      el.classList.add('located');
      setTimeout(() => el.classList.remove('located'), 1800);
    }
  }
}

function onKeyDown(e) {
  if (e.key === 'Escape') {
    const singleCol = window.matchMedia('(max-width: 680px)').matches;
    if (singleCol && state.libraryReading) {
      state.libraryReading = false;
    } else {
      closeLibrary();
    }
  }
}

onMounted(() => {
  loadFiles();
  window.addEventListener('keydown', onKeyDown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown);
  clearTimeout(searchTimer);
});
</script>

<template>
  <section
    id="library"
    :class="{ reading: state.libraryReading }"
    aria-label="文件工作区"
  >
    <header class="fileHeader row">
      <button class="link" id="returnChat" @click="closeLibrary">
        <Icon name="back" :size="20" />返回聊天
      </button>
      <span class="divider"></span>
      <h2 class="ell grow" id="fileTitle">{{ scopeTitle }}</h2>
      <button
        v-if="state.libraryScopeConvId || selectedFile"
        class="link"
        id="fileScope"
        @click="toggleScope"
      >
        {{ state.libraryScopeConvId ? '全部对话' : '仅此对话' }}
      </button>
    </header>

    <div class="fileLayout">
      <nav class="fileNav" aria-label="文件导航">
        <div class="fileBar row">
          <input
            v-model="searchQuery"
            type="search"
            class="input grow"
            id="fileSearch"
            autocomplete="off"
            :placeholder="state.libraryScopeConvId ? '搜索文件名或来源' : '搜索文件或对话'"
            :aria-label="state.libraryScopeConvId ? '搜索文件名或来源' : '搜索文件或对话'"
          />
          <button
            class="ico"
            id="fileMode"
            :title="flatMode ? '切换到文件树' : '切换到文件列表'"
            :aria-label="flatMode ? '切换到文件树' : '切换到文件列表'"
            @click="flatMode = !flatMode"
          >
            <Icon :name="flatMode ? 'folder' : 'list'" :size="20" />
          </button>
        </div>

        <div id="fileTree">
          <div v-if="loading" class="empty">加载中…</div>
          <div v-else-if="flatMode && files.length === 0" class="empty">
            {{ searchQuery ? '没有匹配的结果' : '暂无文件' }}
          </div>
          <template v-else-if="flatMode">
            <button
              v-for="file in files"
              :key="file.id"
              class="fileNode"
              :aria-current="file.id === selectedFileId"
              :title="file.name"
              @click="selectNode(file)"
            >
              <Icon :name="file.isImage ? 'image' : 'file'" :size="17" />
              <span class="grow">
                <span class="ell">{{ file.name }}</span>
                <small class="ell">{{ file.originLabel }} · {{ file.conversationTitle }}</small>
              </span>
            </button>
          </template>

          <div v-else-if="groupedTree.length === 0" class="empty">
            {{ searchQuery ? '没有匹配的结果' : '暂无文件' }}
          </div>
          <template v-else>
            <details
              v-for="entry in groupedTree"
              :key="entry.folder.id"
              :open="Boolean(searchQuery) || expandedConvIds.has(entry.folder.id)"
              @toggle="onConvToggle(entry.folder.id, $event)"
            >
              <summary :title="entry.folder.title">
                <Icon name="right" :size="14" />
                <Icon name="folder" :size="17" />
                <span class="grow ell">{{ entry.folder.title }}</span>
                <small>{{ entry.folder.source === 'siri' ? 'Siri' : '网页' }} · {{ entry.folder.fileCount }}</small>
              </summary>
              <div class="branch">
                <template v-for="og in entry.origins" :key="`${entry.folder.id}:${og.origin}`">
                  <details
                    v-if="!searchQuery || og.items.length > 0"
                    :open="og.items.length > 0 || expandedOriginKeys.has(`${entry.folder.id}:${og.origin}`)"
                    @toggle="onOriginToggle(`${entry.folder.id}:${og.origin}`, $event)"
                  >
                    <summary :title="og.label">
                      <Icon name="right" :size="14" />
                      <Icon name="folder" :size="17" />
                      <span class="grow ell">{{ og.label }}</span>
                      <small>{{ og.items.length }}</small>
                    </summary>
                    <div class="branch">
                      <div v-if="og.items.length === 0" class="small empty">暂无文件</div>
                      <button
                        v-for="file in og.items"
                        :key="file.id"
                        class="fileNode"
                        :aria-current="file.id === selectedFileId"
                        :title="file.name"
                        @click="selectNode(file)"
                      >
                        <Icon :name="file.isImage ? 'image' : 'file'" :size="17" />
                        <span class="grow">
                          <span class="ell">{{ file.name }}</span>
                        </span>
                      </button>
                    </div>
                  </details>
                </template>
              </div>
            </details>
          </template>
        </div>
      </nav>

      <article id="documentPane" aria-label="文档内容">
        <div v-if="!selectedFile" class="empty">
          {{ searchQuery ? '没有匹配的结果' : '请选择左侧文件查看内容' }}
        </div>
        <template v-else>
          <div class="documentHeader row">
            <button
              class="ico treeBack"
              aria-label="返回文件导航"
              title="返回文件导航"
              @click="state.libraryReading = false"
            >
              <Icon name="panel" :size="18" />
            </button>
            <div class="grow">
              <h3 class="ell" :title="selectedFile.name">{{ selectedFile.name }}</h3>
              <div class="small ell">
                {{ selectedFile.conversationSource === 'siri' ? 'Siri' : '网页' }} ·
                {{ selectedFile.conversationTitle }} / {{ selectedFile.originLabel }} ·
                {{ formatFileSize(selectedFile.sizeBytes) }}
              </div>
            </div>
            <div class="row">
              <button
                class="link locateFile"
                title="定位消息"
                aria-label="定位消息"
                @click="locateMessage"
              >
                <Icon name="chat" :size="18" />
                <span>定位消息</span>
              </button>
              <a
                class="link downloadFile"
                :href="`/api/files/${selectedFile.id}?download=1`"
                :download="selectedFile.name"
                title="下载"
                aria-label="下载"
                style="display:inline-flex;align-items:center;gap:6px;min-height:44px;text-decoration:none"
              >
                <Icon name="download" :size="18" />
                <span>下载</span>
              </a>
            </div>
          </div>

          <div class="documentBody" tabindex="0">
            <img
              v-if="selectedFile.isImage"
              :src="`/api/files/${selectedFile.id}`"
              :alt="selectedFile.name"
            />
            <div v-else-if="textLoading" class="empty">正在读取内容…</div>
            <div v-else-if="textError" class="empty">{{ textError }}</div>
            <div v-else-if="!textContent" class="empty">空文件</div>
            <div v-else-if="parsedMarkdown" class="prose">
              <template v-for="(blk, bi) in parsedMarkdown" :key="bi">
                <span v-if="blk.type === 'text'" v-html="blk.html"></span>
                <div v-else class="codeBox">
                  <div class="between"><span>{{ blk.lang }}</span></div>
                  <pre>{{ blk.code }}</pre>
                </div>
              </template>
            </div>
            <div v-else-if="parsedCsv">
              <table>
                <tr v-for="(row, ri) in parsedCsv" :key="ri">
                  <component
                    :is="ri === 0 ? 'th' : 'td'"
                    v-for="(cell, ci) in row"
                    :key="ci"
                  >
                    {{ cell }}
                  </component>
                </tr>
              </table>
            </div>
            <pre v-else>{{ textContent }}</pre>
          </div>
        </template>
      </article>
    </div>
  </section>
</template>

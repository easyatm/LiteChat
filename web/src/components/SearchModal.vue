<script setup>
import { nextTick, onMounted, ref, watch } from 'vue';
import Icon from './Icon.vue';
import { apiRequest } from '../lib/api.js';
import { openConversation, state } from '../lib/store.js';

const emit = defineEmits(['close']);
const query = ref('');
const results = ref([]);
const loading = ref(false);
const inputEl = ref(null);
let searchTimer = null;

async function runSearch() {
  loading.value = true;
  try {
    const q = query.value.trim();
    const res = await apiRequest(`/api/chats${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    results.value = res.chats || [];
  } catch {
    results.value = [];
  } finally {
    loading.value = false;
  }
}

watch(query, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 180);
});

function pickChat(chat) {
  openConversation(chat.id);
  emit('close');
}

onMounted(async () => {
  await runSearch();
  await nextTick();
  inputEl.value?.focus();
});
</script>

<template>
  <div class="modal-overlay" @click.self="emit('close')">
    <div class="modal-card wide" role="dialog" aria-label="搜索对话">
      <div class="dhead">
        <h2>搜索对话</h2>
        <button class="ico" aria-label="关闭" @click="emit('close')">
          <Icon name="close" :size="18" />
        </button>
      </div>
      <div class="body stack">
        <input
          ref="inputEl"
          v-model="query"
          type="search"
          class="input searchBox"
          placeholder="搜索标题或消息内容"
          aria-label="搜索标题或消息内容"
          @keydown.esc="emit('close')"
        />
        <div v-if="loading" class="small">搜索中…</div>
        <div v-else-if="results.length === 0" class="empty">没有找到相关对话</div>
        <div v-else>
          <button
            v-for="chat in results"
            :key="chat.id"
            class="item"
            @click="pickChat(chat)"
          >
            <Icon :name="chat.source === 'siri' ? 'wave' : 'chat'" :size="19" />
            <span class="grow">
              {{ chat.title }}
              <small>{{ chat.source === 'siri' ? 'Siri' : '网页' }} · {{ chat.agentName }}</small>
            </span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

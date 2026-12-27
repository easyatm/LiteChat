<script setup>
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../lib/api.js';
import { copyToClipboard } from '../lib/format.js';
import { showToast } from '../lib/store.js';
import Icon from './Icon.vue';

const props = defineProps({
  projectId: { type: String, required: true },
  logId: { type: String, required: true },
  initialLog: { type: Object, default: null },
});
const emit = defineEmits(['open-file']);

const detail = ref(props.initialLog);
const loading = ref(false);
const error = ref('');

async function loadDetail() {
  if (!props.projectId || !props.logId) return;
  loading.value = true;
  error.value = '';
  try {
    const data = await apiRequest(`/api/projects/${props.projectId}/mcp/logs/${props.logId}`);
    detail.value = data;
  } catch (err) {
    error.value = err.message || '加载操作详情失败';
  } finally {
    loading.value = false;
  }
}

watch(() => [props.projectId, props.logId], loadDetail, { immediate: true });

const formattedArgs = computed(() => {
  const raw = detail.value?.argsJson || '{}';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
});

const formattedResult = computed(() => {
  const raw = detail.value?.resultText || '';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
});

const targetPath = computed(() => {
  try {
    const parsed = JSON.parse(detail.value?.argsJson || '{}');
    return typeof parsed?.path === 'string' && parsed.path ? parsed.path : '';
  } catch {
    return '';
  }
});

const statusLabel = computed(() => {
  const st = detail.value?.status;
  if (st === 'denied') return '已拒绝';
  if (st === 'error' || detail.value?.isError) return '失败';
  return '成功';
});

function formatTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

async function copyText(text, label = '已复制') {
  const ok = await copyToClipboard(text);
  showToast(ok ? label : '复制失败');
}
</script>

<template>
  <div class="proj-tab-scroll selectable">
    <div class="proj-tab-inner">
      <header class="proj-tab-head">
        <div class="proj-tab-title">
          <Icon name="activity" :size="20" />
          <h2>{{ detail?.toolName || detail?.method || 'MCP 操作详情' }}</h2>
          <span v-if="detail" class="mcp-badge" :class="`is-${detail.status}`">{{ statusLabel }}</span>
        </div>
        <div class="proj-input-row">
          <button
            v-if="targetPath"
            type="button"
            class="btn"
            @click="emit('open-file', targetPath)"
          >
            <Icon name="file" :size="15" />打开 {{ targetPath }}
          </button>
          <button type="button" class="btn" :disabled="loading" @click="loadDetail">
            <Icon name="retry" :size="15" />刷新
          </button>
        </div>
      </header>

      <div v-if="error" class="error">{{ error }}</div>
      <div v-else-if="loading && !detail" class="muted">正在加载详情…</div>

      <template v-else-if="detail">
        <section class="proj-card">
          <div class="mcp-meta-grid">
            <div><span class="muted">调用方法</span><strong>{{ detail.method }}</strong></div>
            <div><span class="muted">工具名称</span><strong>{{ detail.toolName || '—' }}</strong></div>
            <div><span class="muted">时间</span><strong>{{ formatTime(detail.createdAt) }}</strong></div>
            <div><span class="muted">耗时</span><strong>{{ detail.durationMs }} ms</strong></div>
            <div><span class="muted">HTTP 状态</span><strong>{{ detail.httpStatus }}</strong></div>
            <div><span class="muted">来源 IP</span><strong>{{ detail.clientIp || '—' }}</strong></div>
            <div><span class="muted">RPC ID</span><strong>{{ detail.rpcId || '—' }}</strong></div>
            <div class="proj-span-2"><span class="muted">User-Agent</span><strong class="proj-mono">{{ detail.userAgent || '—' }}</strong></div>
          </div>
        </section>

        <section class="proj-card">
          <div class="proj-label-row">
            <h3>请求参数</h3>
            <button type="button" class="btn proj-mini-btn" @click="copyText(formattedArgs, '已复制参数')">
              <Icon name="copy" :size="14" />复制
            </button>
          </div>
          <pre class="proj-code-sample">{{ formattedArgs }}</pre>
        </section>

        <section class="proj-card">
          <div class="proj-label-row">
            <h3>{{ detail.isError || detail.status === 'denied' ? '错误信息 / 返回结果' : '返回结果' }}</h3>
            <button type="button" class="btn proj-mini-btn" @click="copyText(formattedResult, '已复制返回结果')">
              <Icon name="copy" :size="14" />复制
            </button>
          </div>
          <pre class="proj-code-sample" :class="{ 'is-error': detail.isError || detail.status === 'denied' }">{{ formattedResult || '（无内容）' }}</pre>
        </section>
      </template>
    </div>
  </div>
</template>

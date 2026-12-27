<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import { renderMermaidSvg, renderPlantUmlSvg } from '../lib/diagrams.js';
import { copyToClipboard } from '../lib/format.js';
import { showToast, state } from '../lib/store.js';

const props = defineProps({
  kind: { type: String, required: true }, // 'mermaid' | 'plantuml'
  code: { type: String, default: '' },
  closed: { type: Boolean, default: true },
  streaming: { type: Boolean, default: false },
});

const svg = ref('');
const error = ref('');
const loading = ref(false);
const showSource = ref(false);
let renderTimer = null;
let renderSeq = 0;

const label = computed(() => (props.kind === 'mermaid' ? 'Mermaid' : 'PlantUML'));
const waitingStream = computed(() => props.streaming && !props.closed);

async function doRender() {
  const source = String(props.code || '').trim();
  if (!source || waitingStream.value) {
    svg.value = '';
    error.value = '';
    loading.value = false;
    return;
  }
  const seq = ++renderSeq;
  loading.value = true;
  error.value = '';
  try {
    const isDark = state.theme === 'dark';
    const output = props.kind === 'mermaid'
      ? await renderMermaidSvg(source, isDark)
      : await renderPlantUmlSvg(source, isDark);
    if (seq !== renderSeq) return;
    svg.value = output;
  } catch (err) {
    if (seq !== renderSeq) return;
    svg.value = '';
    error.value = err?.message || '图表渲染失败';
  } finally {
    if (seq === renderSeq) loading.value = false;
  }
}

function scheduleRender(delay = 180) {
  clearTimeout(renderTimer);
  if (waitingStream.value) return;
  renderTimer = setTimeout(doRender, delay);
}

watch(
  () => [props.kind, props.code, props.closed, props.streaming, state.theme],
  () => {
    if (waitingStream.value) {
      svg.value = '';
      error.value = '';
      loading.value = false;
      return;
    }
    scheduleRender(props.streaming ? 0 : 120);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  clearTimeout(renderTimer);
  renderSeq++;
});

async function copySource() {
  const ok = await copyToClipboard(props.code);
  showToast(ok ? '已复制图表源码' : '复制失败');
}
</script>

<template>
  <div class="codeBox diagram-block" :data-diagram="kind">
    <div class="between diagram-head">
      <span class="diagram-title">
        {{ label }}
        <small v-if="waitingStream" class="diagram-status">生成中…</small>
        <small v-else-if="loading && !svg" class="diagram-status">渲染中…</small>
      </span>
      <div class="diagram-actions">
        <button
          v-if="!waitingStream && (svg || error)"
          type="button"
          :title="showSource ? '查看图表' : '查看源码'"
          @click.stop="showSource = !showSource"
        >
          <Icon :name="showSource ? 'eye' : 'code'" :size="15" />
          {{ showSource ? '图表' : '源码' }}
        </button>
        <button type="button" title="复制源码" @click.stop="copySource">
          <Icon name="copy" :size="15" />复制
        </button>
      </div>
    </div>

    <div v-if="waitingStream || showSource" class="diagram-source-wrap">
      <pre class="diagram-source">{{ code }}</pre>
    </div>
    <div v-else-if="error" class="diagram-error-wrap">
      <p class="diagram-error">{{ label }} 渲染失败：{{ error }}</p>
      <pre class="diagram-source">{{ code }}</pre>
    </div>
    <div v-else-if="svg" class="diagram-canvas selectable" v-html="svg"></div>
    <div v-else class="diagram-placeholder">正在加载 {{ label }} 图表…</div>
  </div>
</template>

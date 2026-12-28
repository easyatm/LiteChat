<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';
import Icon from './Icon.vue';
import DiagramBlock from './DiagramBlock.vue';
import { parseMarkdown } from '../lib/markdown.js';
import { copyToClipboard } from '../lib/format.js';
import { showToast } from '../lib/store.js';

const props = defineProps({
  source: { type: String, default: '' },
  streaming: { type: Boolean, default: false },
});

const blocks = computed(() => parseMarkdown(props.source));
const copiedIdx = ref(-1);
let copiedTimer = null;

async function copyCode(code, idx) {
  const ok = await copyToClipboard(code);
  if (ok) {
    copiedIdx.value = idx;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { copiedIdx.value = -1; }, 1600);
  }
  showToast(ok ? '已复制代码' : '复制失败');
}

onBeforeUnmount(() => clearTimeout(copiedTimer));
</script>

<template>
  <div class="md-view">
    <template v-for="(blk, bi) in blocks" :key="bi">
      <div v-if="blk.type === 'html'" class="md-content" v-html="blk.html"></div>
      <DiagramBlock
        v-else-if="blk.type === 'diagram'"
        :kind="blk.kind"
        :code="blk.code"
        :closed="blk.closed"
        :streaming="streaming"
      />
      <div v-else class="codeBox">
        <div class="md-float-bar" role="toolbar" :aria-label="`${blk.lang} 代码操作`">
          <span v-if="blk.lang && blk.lang !== '代码'" class="md-float-lang">{{ blk.lang }}</span>
          <button
            type="button"
            class="md-float-btn"
            :class="{ 'is-done': copiedIdx === bi }"
            :title="copiedIdx === bi ? '已复制' : '复制代码'"
            :aria-label="copiedIdx === bi ? '已复制' : '复制代码'"
            @click.stop="copyCode(blk.code, bi)"
          >
            <Icon :name="copiedIdx === bi ? 'check' : 'copy'" :size="14" />
          </button>
        </div>
        <pre class="hljs"><code v-html="blk.html"></code></pre>
      </div>
    </template>
  </div>
</template>

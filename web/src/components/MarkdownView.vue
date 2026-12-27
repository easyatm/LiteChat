<script setup>
import { computed } from 'vue';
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

async function copyCode(code) {
  const ok = await copyToClipboard(code);
  showToast(ok ? '已复制代码' : '复制失败');
}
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
        <div class="between">
          <span>{{ blk.lang }}</span>
          <button type="button" @click.stop="copyCode(blk.code)">
            <Icon name="copy" :size="16" />复制
          </button>
        </div>
        <pre class="hljs"><code v-html="blk.html"></code></pre>
      </div>
    </template>
  </div>
</template>

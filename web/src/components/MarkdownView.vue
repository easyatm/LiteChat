<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import DiagramBlock from './DiagramBlock.vue';
import { parseMarkdownDocument } from '../lib/markdown.js';
import { copyToClipboard } from '../lib/format.js';
import { showToast } from '../lib/store.js';

const OUTLINE_KEY = 'litechat_md_outline';

const props = defineProps({
  source: { type: String, default: '' },
  streaming: { type: Boolean, default: false },
  showOutline: { type: Boolean, default: false },
});

const parsed = computed(() => parseMarkdownDocument(props.source));
const blocks = computed(() => parsed.value.blocks);
const headings = computed(() => parsed.value.headings);
const minLevel = computed(() => (headings.value.length ? Math.min(...headings.value.map((h) => h.level)) : 1));
const hasOutline = computed(() => props.showOutline && headings.value.length > 0);

function readOutlineOpen() {
  try {
    const saved = localStorage.getItem(OUTLINE_KEY);
    if (saved === '0') return false;
    if (saved === '1') return true;
  } catch {
    // 忽略本地存储读取异常
  }
  return typeof window !== 'undefined' ? window.innerWidth > 900 : true;
}

const outlineOpen = ref(readOutlineOpen());
const scrollEl = ref(null);
const activeHeadingId = ref('');
const copiedIdx = ref(-1);
let copiedTimer = null;
let spyRaf = 0;

function toggleOutline() {
  outlineOpen.value = !outlineOpen.value;
  try {
    localStorage.setItem(OUTLINE_KEY, outlineOpen.value ? '1' : '0');
  } catch {
    // 忽略存储写入异常
  }
}

function updateActiveHeading() {
  const container = scrollEl.value;
  if (!container || !headings.value.length) return;
  const topEdge = container.getBoundingClientRect().top + 48;
  let current = headings.value[0].id;
  for (const h of headings.value) {
    const el = container.querySelector(`[data-md-heading="${h.id}"]`);
    if (!el) continue;
    if (el.getBoundingClientRect().top <= topEdge) current = h.id;
    else break;
  }
  activeHeadingId.value = current;
}

function onScrollSpy() {
  if (!hasOutline.value || spyRaf) return;
  spyRaf = requestAnimationFrame(() => {
    spyRaf = 0;
    updateActiveHeading();
  });
}

function jumpToHeading(id) {
  const container = scrollEl.value;
  if (!container) return;
  const target = container.querySelector(`[data-md-heading="${id}"]`);
  if (!target) return;
  activeHeadingId.value = id;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (typeof window !== 'undefined' && window.innerWidth <= 900) {
    outlineOpen.value = false;
  }
}

watch(headings, () => {
  if (hasOutline.value) nextTick(updateActiveHeading);
});

async function copyCode(code, idx) {
  const ok = await copyToClipboard(code);
  if (ok) {
    copiedIdx.value = idx;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { copiedIdx.value = -1; }, 1600);
  }
  showToast(ok ? '已复制代码' : '复制失败');
}

onBeforeUnmount(() => {
  clearTimeout(copiedTimer);
  if (spyRaf) cancelAnimationFrame(spyRaf);
});
</script>

<template>
  <!-- 带大纲目录的 Markdown 预览布局（仅文件预览开启且存在标题时启用） -->
  <div v-if="hasOutline" class="md-outline-layout">
    <aside v-if="outlineOpen" class="md-outline" aria-label="文档大纲">
      <div class="md-outline-head">
        <span>大纲</span>
        <button type="button" class="ico md-outline-close" title="收起大纲" aria-label="收起大纲" @click="toggleOutline">
          <Icon name="close" :size="14" />
        </button>
      </div>
      <nav class="md-outline-list">
        <button
          v-for="item in headings"
          :key="item.id"
          type="button"
          class="md-outline-item ell"
          :class="{ active: activeHeadingId === item.id, [`is-h${Math.min(item.level, 4)}`]: true }"
          :style="{ paddingLeft: `${10 + (item.level - minLevel) * 12}px` }"
          :title="item.text"
          @click="jumpToHeading(item.id)"
        >{{ item.text }}</button>
      </nav>
    </aside>

    <div ref="scrollEl" class="md-outline-scroll" @scroll="onScrollSpy">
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
    </div>

    <button
      v-if="!outlineOpen"
      type="button"
      class="md-outline-fab"
      title="展开大纲"
      aria-label="展开大纲"
      @click="toggleOutline"
    >
      <Icon name="list" :size="15" />
      <span>大纲</span>
    </button>
  </div>

  <!-- 常规内联 Markdown 视图（聊天消息或无标题文档） -->
  <div v-else class="md-view">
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

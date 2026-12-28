<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Icon from './Icon.vue';
import { fitMermaidLabelBoxes, renderMermaidSvg, renderPlantUmlSvg } from '../lib/diagrams.js';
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
const copied = ref(false);
const blockEl = ref(null);
const canvasEl = ref(null);
const lockedHeight = ref(0);

// 大屏模态查看器状态（缩放 + 拖拽平移）
const lightboxOpen = ref(false);
const lbShowSource = ref(false);
const lbStageEl = ref(null);
const lbSvgWrapEl = ref(null);
const lbScale = ref(1);
const lbNatural = ref({ w: 0, h: 0 });
const lbPanX = ref(0);
const lbPanY = ref(0);
const lbDragging = ref(false);
let dragOrigin = { x: 0, y: 0, panX: 0, panY: 0 };
let dragMoved = false;

let renderTimer = null;
let copiedTimer = null;
let renderSeq = 0;

const label = computed(() => (props.kind === 'mermaid' ? 'Mermaid' : 'PlantUML'));
const waitingStream = computed(() => props.streaming && !props.closed);

// 仅使用 translate3d 平移；缩放直接修改 SVG 像素宽高，确保任意倍率下都是清晰矢量而非位图拉伸
const lbTransformStyle = computed(() => ({
  transform: `translate3d(${lbPanX.value}px, ${lbPanY.value}px, 0)`,
}));

function captureRenderedHeight() {
  const el = canvasEl.value || blockEl.value;
  const h = Math.round(el?.getBoundingClientRect().height || 0);
  if (h >= 60) lockedHeight.value = h;
}

function toggleSource() {
  if (!showSource.value) {
    // 切换至源码前锁定当前图表渲染高度，防止文档上下跳动
    captureRenderedHeight();
    showSource.value = true;
  } else {
    showSource.value = false;
    nextTick(() => {
      // 切回图表后解除锁定，保持自然尺寸并复核标签边框尺寸
      lockedHeight.value = 0;
      syncFittedLabels();
    });
  }
}

function syncFittedLabels() {
  if (props.kind !== 'mermaid') return;
  nextTick(() => {
    const inlineSvg = canvasEl.value?.querySelector('svg');
    if (inlineSvg) fitMermaidLabelBoxes(inlineSvg);
    const lbSvg = lbSvgWrapEl.value?.querySelector('svg');
    if (lbSvg) fitMermaidLabelBoxes(lbSvg);
  });
}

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
    syncFittedLabels();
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

async function copySource() {
  const ok = await copyToClipboard(props.code);
  if (ok) {
    copied.value = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { copied.value = false; }, 1600);
  }
  showToast(ok ? '已复制图表源码' : '复制失败');
}

// ===== 大屏查看器矢量缩放与拖拽 =====
function getNaturalSvgSize() {
  const svgEl = lbSvgWrapEl.value?.querySelector('svg');
  if (!svgEl) return { w: 0, h: 0 };
  const vb = svgEl.viewBox?.baseVal;
  if (vb && vb.width > 0 && vb.height > 0) return { w: vb.width, h: vb.height };
  const attrW = parseFloat(svgEl.getAttribute('width'));
  const attrH = parseFloat(svgEl.getAttribute('height'));
  if (Number.isFinite(attrW) && attrW > 0 && Number.isFinite(attrH) && attrH > 0) {
    return { w: attrW, h: attrH };
  }
  try {
    const bbox = svgEl.getBBox();
    if (bbox.width > 0 && bbox.height > 0) return { w: bbox.width, h: bbox.height };
  } catch {
    // 忽略隐藏元素 getBBox 异常
  }
  const rect = svgEl.getBoundingClientRect();
  return { w: rect.width || 600, h: rect.height || 300 };
}

function applyLightboxSvgSize() {
  const svgEl = lbSvgWrapEl.value?.querySelector('svg');
  if (!svgEl) return;
  let { w, h } = lbNatural.value;
  if (!w || !h) {
    const measured = getNaturalSvgSize();
    w = measured.w;
    h = measured.h;
    if (w > 0 && h > 0) lbNatural.value = { w, h };
  }
  if (w > 0 && h > 0) {
    const s = lbScale.value || 1;
    // 覆盖 Mermaid 默认的 width="100%" / max-width 内联样式，直接按真实矢量尺寸渲染
    svgEl.removeAttribute('width');
    svgEl.removeAttribute('height');
    svgEl.style.maxWidth = 'none';
    svgEl.style.maxHeight = 'none';
    svgEl.style.width = `${Math.round(w * s)}px`;
    svgEl.style.height = `${Math.round(h * s)}px`;
  }
}

function fitLightbox() {
  nextTick(() => {
    const stage = lbStageEl.value;
    if (!stage) return;
    const measured = getNaturalSvgSize();
    if (measured.w > 0 && measured.h > 0) lbNatural.value = measured;
    const { w, h } = lbNatural.value;
    const padX = 80;
    const padY = 120;
    const maxW = Math.max(200, stage.clientWidth - padX);
    const maxH = Math.max(160, stage.clientHeight - padY);
    if (w > 0 && h > 0) {
      const next = Math.min(maxW / w, maxH / h, 2.5);
      lbScale.value = Math.max(0.2, Math.round(next * 100) / 100);
    } else {
      lbScale.value = 1;
    }
    lbPanX.value = 0;
    lbPanY.value = 0;
    applyLightboxSvgSize();
  });
}

function zoomLightbox(delta) {
  const next = Math.max(0.15, Math.min(6, Math.round((lbScale.value + delta) * 100) / 100));
  lbScale.value = next;
  nextTick(applyLightboxSvgSize);
}

function resetActualSize() {
  lbScale.value = 1;
  lbPanX.value = 0;
  lbPanY.value = 0;
  nextTick(applyLightboxSvgSize);
}

function openLightbox() {
  if (!svg.value && !error.value) return;
  lbNatural.value = { w: 0, h: 0 };
  lbShowSource.value = !svg.value;
  lightboxOpen.value = true;
  if (svg.value) fitLightbox();
}

watch([lbScale, svg, lbShowSource], () => {
  if (lightboxOpen.value && !lbShowSource.value) {
    nextTick(() => {
      applyLightboxSvgSize();
      if (props.kind === 'mermaid') {
        const lbSvg = lbSvgWrapEl.value?.querySelector('svg');
        if (lbSvg) fitMermaidLabelBoxes(lbSvg);
      }
    });
  }
});

function closeLightbox() {
  lightboxOpen.value = false;
  lbDragging.value = false;
}

function onLbWheel(event) {
  if (lbShowSource.value) return;
  event.preventDefault();
  const step = Math.abs(event.deltaY) > 60 ? 0.18 : 0.12;
  zoomLightbox(event.deltaY < 0 ? step : -step);
}

function onLbPointerDown(event) {
  if (lbShowSource.value || event.button !== 0) return;
  if (event.target.closest('button')) return;
  event.preventDefault();
  window.getSelection?.()?.removeAllRanges();
  lbDragging.value = true;
  dragMoved = false;
  dragOrigin = {
    x: event.clientX,
    y: event.clientY,
    panX: lbPanX.value,
    panY: lbPanY.value,
  };
  event.currentTarget.setPointerCapture?.(event.pointerId);
}

function onLbPointerMove(event) {
  if (!lbDragging.value) return;
  const dx = event.clientX - dragOrigin.x;
  const dy = event.clientY - dragOrigin.y;
  if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragMoved = true;
  lbPanX.value = dragOrigin.panX + dx;
  lbPanY.value = dragOrigin.panY + dy;
}

function onLbPointerUp() {
  lbDragging.value = false;
}

function onStageClick(event) {
  // 拖拽平移结束触发的 click 不关闭；点击图表内部也不关闭
  if (dragMoved) {
    dragMoved = false;
    return;
  }
  if (lbSvgWrapEl.value?.contains(event.target)) return;
  const rect = lbSvgWrapEl.value?.getBoundingClientRect();
  if (rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) return;
  closeLightbox();
}

function onLbKeydown(event) {
  if (!lightboxOpen.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeLightbox();
  } else if (!lbShowSource.value && (event.key === '+' || event.key === '=')) {
    event.preventDefault();
    zoomLightbox(0.2);
  } else if (!lbShowSource.value && event.key === '-') {
    event.preventDefault();
    zoomLightbox(-0.2);
  } else if (!lbShowSource.value && event.key === '0') {
    event.preventDefault();
    fitLightbox();
  }
}

watch(lightboxOpen, (open) => {
  if (open) window.addEventListener('keydown', onLbKeydown);
  else window.removeEventListener('keydown', onLbKeydown);
});

onBeforeUnmount(() => {
  clearTimeout(renderTimer);
  clearTimeout(copiedTimer);
  window.removeEventListener('keydown', onLbKeydown);
  renderSeq++;
});
</script>

<template>
  <div ref="blockEl" class="codeBox diagram-block" :data-diagram="kind">
    <!-- 无顶栏标题，悬浮于右上角的现代毛玻璃操作条 -->
    <div class="md-float-bar" role="toolbar" :aria-label="`${label} 图表操作`">
      <span class="md-float-lang">{{ label }}</span>
      <button
        v-if="!waitingStream && svg"
        type="button"
        class="md-float-btn"
        title="大屏查看"
        aria-label="大屏查看"
        @click.stop="openLightbox"
      >
        <Icon name="maximize" :size="14" />
      </button>
      <button
        v-if="!waitingStream && (svg || error)"
        type="button"
        class="md-float-btn"
        :class="{ 'is-active': showSource }"
        :title="showSource ? '查看图表' : '查看源码'"
        :aria-label="showSource ? '查看图表' : '查看源码'"
        @click.stop="toggleSource"
      >
        <Icon :name="showSource ? 'eye' : 'code'" :size="14" />
      </button>
      <button
        type="button"
        class="md-float-btn"
        :class="{ 'is-done': copied }"
        :title="copied ? '已复制' : '复制源码'"
        :aria-label="copied ? '已复制' : '复制源码'"
        @click.stop="copySource"
      >
        <Icon :name="copied ? 'check' : 'copy'" :size="14" />
      </button>
    </div>

    <!-- 源码视图（锁定为切换前的图表渲染高度，防止文档上下跳动） -->
    <div
      v-if="waitingStream || showSource"
      class="diagram-source-wrap"
      :style="showSource && lockedHeight ? { height: lockedHeight + 'px' } : undefined"
    >
      <pre class="diagram-source selectable">{{ code }}</pre>
      <div v-if="waitingStream" class="diagram-state-pill" role="status">
        <span class="diagram-pulse-dot" aria-hidden="true"></span>
        <span>{{ label }} · 生成中…</span>
      </div>
    </div>

    <!-- 错误视图 -->
    <div v-else-if="error" class="diagram-error-wrap">
      <p class="diagram-error">{{ label }} 渲染失败：{{ error }}</p>
      <pre class="diagram-source selectable">{{ code }}</pre>
    </div>

    <!-- 图表视图（双击同样弹出大屏查看） -->
    <div
      v-else-if="svg"
      ref="canvasEl"
      class="diagram-canvas selectable"
      title="双击大屏查看"
      @dblclick="openLightbox"
    >
      <div class="diagram-svg-inner" v-html="svg"></div>
      <div v-if="loading" class="diagram-state-pill" role="status">
        <span class="diagram-pulse-dot" aria-hidden="true"></span>
        <span>更新中…</span>
      </div>
    </div>

    <!-- 首次加载占位 -->
    <div v-else class="diagram-placeholder" role="status">
      <span class="diagram-pulse-dot" aria-hidden="true"></span>
      <span>正在渲染 {{ label }} 图表…</span>
    </div>

    <!-- 大屏缩放查看器 -->
    <Teleport to="body">
      <Transition name="lb-fade">
        <div
          v-if="lightboxOpen"
          class="diagram-lightbox"
          role="dialog"
          aria-modal="true"
          :aria-label="`${label} 大屏查看`"
          @click.self="closeLightbox"
        >
          <div class="lb-toolbar" role="toolbar" :aria-label="`${label} 缩放与操作`">
            <span class="lb-title">{{ label }}</span>
            <span class="lb-sep"></span>
            <template v-if="!lbShowSource && svg">
              <button type="button" class="lb-btn" title="缩小 (-)" aria-label="缩小" @click="zoomLightbox(-0.2)">
                <Icon name="zoomOut" :size="16" />
              </button>
              <span class="lb-scale">{{ Math.round(lbScale * 100) }}%</span>
              <button type="button" class="lb-btn" title="放大 (+)" aria-label="放大" @click="zoomLightbox(0.2)">
                <Icon name="zoomIn" :size="16" />
              </button>
              <button type="button" class="lb-btn" title="原始大小 (100%)" aria-label="原始大小" @click="resetActualSize">
                <Icon name="actualSize" :size="16" />
              </button>
              <button type="button" class="lb-btn" title="适应窗口 (0)" aria-label="适应窗口" @click="fitLightbox">
                <Icon name="fitScreen" :size="16" />
              </button>
              <span class="lb-sep"></span>
            </template>
            <button
              type="button"
              class="lb-btn"
              :class="{ 'is-active': lbShowSource }"
              :title="lbShowSource ? '查看图表' : '查看源码'"
              :aria-label="lbShowSource ? '查看图表' : '查看源码'"
              @click="lbShowSource = !lbShowSource; if (!lbShowSource && svg) fitLightbox()"
            >
              <Icon :name="lbShowSource ? 'eye' : 'code'" :size="16" />
            </button>
            <button
              type="button"
              class="lb-btn"
              :class="{ 'is-done': copied }"
              :title="copied ? '已复制' : '复制源码'"
              :aria-label="copied ? '已复制' : '复制源码'"
              @click="copySource"
            >
              <Icon :name="copied ? 'check' : 'copy'" :size="16" />
            </button>
            <span class="lb-sep"></span>
            <button type="button" class="lb-btn" title="关闭 (Esc)" aria-label="关闭" @click="closeLightbox">
              <Icon name="close" :size="17" />
            </button>
          </div>

          <div
            v-if="lbShowSource"
            class="lb-source-panel selectable"
          >
            <pre class="diagram-source">{{ code }}</pre>
          </div>
          <div
            v-else
            ref="lbStageEl"
            class="lb-stage"
            :class="{ 'is-dragging': lbDragging }"
            @wheel="onLbWheel"
            @pointerdown="onLbPointerDown"
            @pointermove="onLbPointerMove"
            @pointerup="onLbPointerUp"
            @pointercancel="onLbPointerUp"
            @click="onStageClick"
          >
            <div ref="lbSvgWrapEl" class="lb-svg-wrap" :style="lbTransformStyle" v-html="svg"></div>
            <div class="lb-hint">滚轮缩放 · 拖拽平移 · Esc 关闭</div>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

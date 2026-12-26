// 全局 VS Code 风格悬浮半透明滚动条控制器
// 不占用任何文档流宽度，悬浮显示于内容之上，支持滚轮、悬浮显示、拖拽滑块与轨道点击

const THUMB_MIN = 24;
const TRACK_PAD = 2;
const HIDE_DELAY = 1100;

let initialized = false;
let layer = null;
let vTrack = null;
let vThumb = null;
let hTrack = null;
let hThumb = null;

let activeVEl = null;
let activeHEl = null;
let hideVTimer = null;
let hideHTimer = null;
let dragging = null; // { axis: 'v'|'h', el, startPointer, startScroll, ratio, maxScroll }
let rafId = 0;

function isIgnored(el) {
  if (!el || el.nodeType !== 1) return true;
  if (el.closest?.('.monaco-editor')) return true;
  return false;
}

function getScrollMetrics(el) {
  const isDoc = el === document.documentElement || el === document.body;
  const scrollTop = isDoc ? window.scrollY : el.scrollTop;
  const scrollLeft = isDoc ? window.scrollX : el.scrollLeft;
  const scrollHeight = el.scrollHeight;
  const scrollWidth = el.scrollWidth;
  const clientHeight = isDoc ? window.innerHeight : el.clientHeight;
  const clientWidth = isDoc ? window.innerWidth : el.clientWidth;
  const rect = isDoc
    ? { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth, height: window.innerHeight }
    : el.getBoundingClientRect();
  return { isDoc, scrollTop, scrollLeft, scrollHeight, scrollWidth, clientHeight, clientWidth, rect };
}

function canScrollAxis(el, axis) {
  if (isIgnored(el)) return false;
  const style = getComputedStyle(el);
  if (axis === 'v') {
    const oy = style.overflowY;
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return false;
    return el.scrollHeight > el.clientHeight + 2;
  }
  const ox = style.overflowX;
  if (ox !== 'auto' && ox !== 'scroll' && ox !== 'overlay') return false;
  return el.scrollWidth > el.clientWidth + 2;
}

function findScrollableAncestor(target, axis) {
  let node = target?.nodeType === 1 ? target : target?.parentElement;
  while (node && node !== document.documentElement) {
    if (node === layer || layer?.contains(node)) return null;
    if (canScrollAxis(node, axis)) return node;
    node = node.parentElement;
  }
  return null;
}

function setVThumbVisible(visible) {
  if (!vTrack) return;
  vTrack.classList.toggle('is-visible', visible);
}

function setHThumbVisible(visible) {
  if (!hTrack) return;
  hTrack.classList.toggle('is-visible', visible);
}

function scheduleHideV() {
  clearTimeout(hideVTimer);
  if (dragging?.axis === 'v') return;
  hideVTimer = setTimeout(() => {
    if (dragging?.axis !== 'v' && !vTrack?.matches(':hover')) {
      setVThumbVisible(false);
    }
  }, HIDE_DELAY);
}

function scheduleHideH() {
  clearTimeout(hideHTimer);
  if (dragging?.axis === 'h') return;
  hideHTimer = setTimeout(() => {
    if (dragging?.axis !== 'h' && !hTrack?.matches(':hover')) {
      setHThumbVisible(false);
    }
  }, HIDE_DELAY);
}

function updateVertical() {
  const el = activeVEl;
  if (!el || !el.isConnected || !canScrollAxis(el, 'v')) {
    setVThumbVisible(false);
    return;
  }
  const m = getScrollMetrics(el);
  if (m.rect.width < 12 || m.rect.height < 24) {
    setVThumbVisible(false);
    return;
  }
  const trackHeight = Math.max(0, m.rect.height - TRACK_PAD * 2);
  const ratio = m.clientHeight / m.scrollHeight;
  const thumbHeight = Math.max(THUMB_MIN, Math.min(trackHeight, trackHeight * ratio));
  const maxScroll = Math.max(1, m.scrollHeight - m.clientHeight);
  const maxOffset = Math.max(0, trackHeight - thumbHeight);
  const top = (m.scrollTop / maxScroll) * maxOffset;

  vTrack.style.top = `${m.rect.top + TRACK_PAD}px`;
  vTrack.style.left = `${m.rect.right - 10}px`;
  vTrack.style.height = `${trackHeight}px`;
  vThumb.style.height = `${thumbHeight}px`;
  vThumb.style.transform = `translate3d(0, ${top}px, 0)`;
}

function updateHorizontal() {
  const el = activeHEl;
  if (!el || !el.isConnected || !canScrollAxis(el, 'h')) {
    setHThumbVisible(false);
    return;
  }
  const m = getScrollMetrics(el);
  if (m.rect.width < 24 || m.rect.height < 12) {
    setHThumbVisible(false);
    return;
  }
  const isCompactBar = m.rect.height <= 48;
  const trackWidth = Math.max(0, m.rect.width - TRACK_PAD * 2);
  const ratio = m.clientWidth / m.scrollWidth;
  const thumbWidth = Math.max(THUMB_MIN, Math.min(trackWidth, trackWidth * ratio));
  const maxScroll = Math.max(1, m.scrollWidth - m.clientWidth);
  const maxOffset = Math.max(0, trackWidth - thumbWidth);
  const left = (m.scrollLeft / maxScroll) * maxOffset;

  hTrack.classList.toggle('is-slim', isCompactBar);
  hTrack.style.left = `${m.rect.left + TRACK_PAD}px`;
  hTrack.style.top = `${m.rect.bottom - (isCompactBar ? 6 : 10)}px`;
  hTrack.style.width = `${trackWidth}px`;
  hThumb.style.width = `${thumbWidth}px`;
  hThumb.style.transform = `translate3d(${left}px, 0, 0)`;
}

function scheduleUpdate() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    if (vTrack?.classList.contains('is-visible')) updateVertical();
    if (hTrack?.classList.contains('is-visible')) updateHorizontal();
  });
}

function activate(axis, el) {
  if (axis === 'v') {
    activeVEl = el;
    updateVertical();
    setVThumbVisible(true);
    scheduleHideV();
  } else {
    activeHEl = el;
    updateHorizontal();
    setHThumbVisible(true);
    scheduleHideH();
  }
}

function handleScroll(event) {
  const target = event.target;
  if (!target || target === document) return;
  if (isIgnored(target)) return;
  if (canScrollAxis(target, 'v')) activate('v', target);
  if (canScrollAxis(target, 'h')) activate('h', target);
}

function handlePointerMove(event) {
  if (dragging) {
    const { axis, el, startPointer, startScroll, maxScroll, maxOffset } = dragging;
    const delta = (axis === 'v' ? event.clientY : event.clientX) - startPointer;
    const nextScroll = maxOffset > 0 ? startScroll + (delta / maxOffset) * maxScroll : startScroll;
    if (axis === 'v') {
      el.scrollTop = Math.max(0, Math.min(maxScroll, nextScroll));
      updateVertical();
    } else {
      el.scrollLeft = Math.max(0, Math.min(maxScroll, nextScroll));
      updateHorizontal();
    }
    return;
  }
  const vEl = findScrollableAncestor(event.target, 'v');
  if (vEl) {
    activate('v', vEl);
  } else if (activeVEl && !vTrack?.matches(':hover')) {
    scheduleHideV();
  }
  const hEl = findScrollableAncestor(event.target, 'h');
  if (hEl) {
    activate('h', hEl);
  } else if (activeHEl && !hTrack?.matches(':hover')) {
    scheduleHideH();
  }
}

function startDrag(axis, event) {
  const el = axis === 'v' ? activeVEl : activeHEl;
  if (!el || !el.isConnected) return;
  event.preventDefault();
  event.stopPropagation();

  const m = getScrollMetrics(el);
  if (axis === 'v') {
    const trackHeight = Math.max(0, m.rect.height - TRACK_PAD * 2);
    const thumbHeight = vThumb.getBoundingClientRect().height;
    const maxScroll = Math.max(0, m.scrollHeight - m.clientHeight);
    const maxOffset = Math.max(0, trackHeight - thumbHeight);
    dragging = { axis, el, startPointer: event.clientY, startScroll: m.scrollTop, maxScroll, maxOffset };
    vTrack.classList.add('is-dragging');
    clearTimeout(hideVTimer);
  } else {
    const trackWidth = Math.max(0, m.rect.width - TRACK_PAD * 2);
    const thumbWidth = hThumb.getBoundingClientRect().width;
    const maxScroll = Math.max(0, m.scrollWidth - m.clientWidth);
    const maxOffset = Math.max(0, trackWidth - thumbWidth);
    dragging = { axis, el, startPointer: event.clientX, startScroll: m.scrollLeft, maxScroll, maxOffset };
    hTrack.classList.add('is-dragging');
    clearTimeout(hideHTimer);
  }
  document.body.classList.add('lc-scroll-dragging');
}

function endDrag() {
  if (!dragging) return;
  const { axis } = dragging;
  dragging = null;
  document.body.classList.remove('lc-scroll-dragging');
  if (axis === 'v') {
    vTrack.classList.remove('is-dragging');
    scheduleHideV();
  } else {
    hTrack.classList.remove('is-dragging');
    scheduleHideH();
  }
}

function handleTrackClick(axis, event) {
  if (event.target === (axis === 'v' ? vThumb : hThumb)) return;
  const el = axis === 'v' ? activeVEl : activeHEl;
  if (!el || !el.isConnected) return;
  event.preventDefault();
  event.stopPropagation();
  const m = getScrollMetrics(el);
  if (axis === 'v') {
    const trackRect = vTrack.getBoundingClientRect();
    const clickRatio = Math.max(0, Math.min(1, (event.clientY - trackRect.top) / Math.max(1, trackRect.height)));
    el.scrollTop = clickRatio * (m.scrollHeight - m.clientHeight);
    updateVertical();
  } else {
    const trackRect = hTrack.getBoundingClientRect();
    const clickRatio = Math.max(0, Math.min(1, (event.clientX - trackRect.left) / Math.max(1, trackRect.width)));
    el.scrollLeft = clickRatio * (m.scrollWidth - m.clientWidth);
    updateHorizontal();
  }
}

export function initOverlayScrollbars() {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;

  layer = document.createElement('div');
  layer.className = 'lc-scroll-layer';
  layer.setAttribute('aria-hidden', 'true');

  vTrack = document.createElement('div');
  vTrack.className = 'lc-scroll-track lc-scroll-v';
  vThumb = document.createElement('div');
  vThumb.className = 'lc-scroll-thumb';
  vTrack.appendChild(vThumb);

  hTrack = document.createElement('div');
  hTrack.className = 'lc-scroll-track lc-scroll-h';
  hThumb = document.createElement('div');
  hThumb.className = 'lc-scroll-thumb';
  hTrack.appendChild(hThumb);

  layer.appendChild(vTrack);
  layer.appendChild(hTrack);
  document.body.appendChild(layer);

  vThumb.addEventListener('pointerdown', (e) => startDrag('v', e));
  hThumb.addEventListener('pointerdown', (e) => startDrag('h', e));
  vTrack.addEventListener('pointerdown', (e) => handleTrackClick('v', e));
  hTrack.addEventListener('pointerdown', (e) => handleTrackClick('h', e));
  vTrack.addEventListener('pointerenter', () => clearTimeout(hideVTimer));
  hTrack.addEventListener('pointerenter', () => clearTimeout(hideHTimer));
  vTrack.addEventListener('pointerleave', scheduleHideV);
  hTrack.addEventListener('pointerleave', scheduleHideH);

  window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
  window.addEventListener('pointermove', handlePointerMove, { passive: true });
  window.addEventListener('pointerup', endDrag, { passive: true });
  window.addEventListener('pointercancel', endDrag, { passive: true });
  window.addEventListener('resize', scheduleUpdate, { passive: true });
  document.addEventListener('mouseleave', () => {
    if (!dragging) {
      setVThumbVisible(false);
      setHThumbVisible(false);
    }
  });
}

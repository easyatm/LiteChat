// 全局右键菜单控制（仿桌面窗口行为）
// - 输入框（text/search/password/email/url/tel/number）、textarea、contenteditable：保留浏览器原生右键菜单
// - Monaco 编辑器（.monaco-editor）：保留编辑器自带右键菜单
// - 已由业务组件自定义接管的区域（如文件树右键菜单，event.defaultPrevented 为 true）：不重复拦截
// - 其余区域：全局阻止浏览器原生右键菜单；若当前存在选中文本，则弹出统一样式的自绘「复制」菜单

let initialized = false;
let backdropEl = null;
let menuEl = null;
let copyBtn = null;
let activeText = '';

function isEditableTarget(target) {
  if (!target || target.nodeType !== 1) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (target.getAttribute('type') || 'text').toLowerCase();
    return ['text', 'search', 'password', 'email', 'url', 'tel', 'number'].includes(type);
  }
  return false;
}

function isMonacoTarget(target) {
  return Boolean(target?.closest?.('.monaco-editor, .context-view'));
}

async function copyToClipboard(text) {
  if (!text) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // 内网 HTTP 环境降级到 execCommand
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
  document.body.appendChild(area);
  const sel = window.getSelection();
  const savedRanges = [];
  if (sel) {
    for (let i = 0; i < sel.rangeCount; i++) savedRanges.push(sel.getRangeAt(i).cloneRange());
  }
  area.select();
  try {
    document.execCommand('copy');
  } catch {
    // 忽略复制异常
  }
  document.body.removeChild(area);
  if (sel && savedRanges.length) {
    sel.removeAllRanges();
    for (const r of savedRanges) sel.addRange(r);
  }
}

function ensureDom() {
  if (backdropEl) return;
  backdropEl = document.createElement('div');
  backdropEl.className = 'lc-global-ctx-backdrop';
  backdropEl.hidden = true;

  menuEl = document.createElement('div');
  menuEl.className = 'ctx-menu lc-global-ctx-menu';
  menuEl.setAttribute('role', 'menu');

  copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'ctx-item';
  copyBtn.innerHTML = '<span>复制</span><kbd>Ctrl+C</kbd>';

  menuEl.appendChild(copyBtn);
  backdropEl.appendChild(menuEl);
  document.body.appendChild(backdropEl);

  copyBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const text = activeText;
    hideMenu();
    copyToClipboard(text);
  });

  backdropEl.addEventListener('click', () => hideMenu());
  backdropEl.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    hideMenu();
    // 若菜单打开时再次右键，重新判定光标下方目标并按规则响应
    const below = document.elementFromPoint(event.clientX, event.clientY);
    if (!below) return;
    if (isEditableTarget(below) || isMonacoTarget(below)) return;
    const selected = window.getSelection()?.toString() || '';
    if (selected.trim()) {
      showCopyMenu(event.clientX, event.clientY, selected);
    }
  });

  menuEl.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
}

function showCopyMenu(x, y, text) {
  ensureDom();
  activeText = text;
  backdropEl.hidden = false;
  menuEl.style.left = `${x}px`;
  menuEl.style.top = `${y}px`;
  requestAnimationFrame(() => {
    if (backdropEl.hidden) return;
    const w = menuEl.offsetWidth || 150;
    const h = menuEl.offsetHeight || 40;
    const nx = Math.max(6, Math.min(window.innerWidth - w - 6, x));
    const ny = Math.max(6, Math.min(window.innerHeight - h - 6, y));
    menuEl.style.left = `${nx}px`;
    menuEl.style.top = `${ny}px`;
  });
}

function hideMenu() {
  if (!backdropEl || backdropEl.hidden) return;
  backdropEl.hidden = true;
  activeText = '';
}

function handleContextMenu(event) {
  // 业务组件（如文件树）已接管右键菜单时不再介入
  if (event.defaultPrevented) return;
  const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
  if (!target) return;
  // 文本框与可编辑区保留浏览器原生右键菜单
  if (isEditableTarget(target)) return;
  // Monaco 编辑器保留自身右键菜单
  if (isMonacoTarget(target)) return;

  // 全局禁止浏览器原生右键菜单
  event.preventDefault();

  const selected = window.getSelection()?.toString() || '';
  if (selected.trim()) {
    showCopyMenu(event.clientX, event.clientY, selected);
  } else {
    hideMenu();
  }
}

export function initGlobalContextMenu() {
  if (initialized || typeof document === 'undefined') return;
  initialized = true;
  window.addEventListener('contextmenu', handleContextMenu);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideMenu();
  });
  window.addEventListener('scroll', hideMenu, { capture: true, passive: true });
  window.addEventListener('resize', hideMenu, { passive: true });
}

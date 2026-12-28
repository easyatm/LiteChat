<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { apiRequest } from '../lib/api.js';
import { showConfirm } from '../lib/dialog.js';
import { getFileIcon } from '../lib/fileIcons.js';
import { openConversation, showToast, startNewChat, state } from '../lib/store.js';
import { fileUrl, svgImage } from '../lib/preview.js';
import { tryParseSimpleCsv } from '../lib/markdown.js';
import { copyToClipboard, formatFileSize } from '../lib/format.js';
import {
  useWorkbench,
  binary,
  canPreview,
  collectDroppedEntries,
  isFileTab,
  dirty,
  image,
  ext,
  language,
  labels,
  warn,
} from '../lib/workbench.js';
import Icon from './Icon.vue';
import CodeEditor from './CodeEditor.vue';
import MarkdownView from './MarkdownView.vue';
import McpLogTab from './McpLogTab.vue';
import PathInput from './PathInput.vue';
import ProjectSettingsTab from './ProjectSettingsTab.vue';
import './workspace.css';

const {
  project, spaces, space, current, readonly, tree, tabs, active, selected, selectedIds, selectedNodes, undoStack, redoStack, expanded, search, trash, timeline, diff, mode, page, frame, runtimeError, previewLogs, clearPreviewLogs, clipboard, layout, prefix, visible,
  mcpLogs, mcpUnread, mcpEnabled, mcpLoading,
  selectSingle, toggleSelect, selectRange, selectAllVisible, clearSelection,
  display, focus, promoteTab, pinTab, getHistory, open, refresh, save, closeTab, closeTabs, revealInExplorer, revealInTree, leave, choose, create, uploadBatch, modify, moveNodes, undoTreeOp, redoTreeOp, trashWithConfirm, pasteInto, compare, revert, resolveConflict, attach, runPage,
  openSettingsTab, openMcpLogTab, loadMcpLogs, clearMcpLogs, toggleSideTab,
} = useWorkbench();

const editorPaneEl = ref(null);
const consoleFilter = ref('all'); // all | error | warn | log
const consoleCounts = computed(() => {
  let error = 0;
  let warnCount = 0;
  let log = 0;
  for (const item of previewLogs.value) {
    if (item.level === 'error') error++;
    else if (item.level === 'warn') warnCount++;
    else log++;
  }
  return { total: previewLogs.value.length, error, warn: warnCount, log };
});
const filteredPreviewLogs = computed(() => {
  if (consoleFilter.value === 'all') return previewLogs.value;
  if (consoleFilter.value === 'log') return previewLogs.value.filter(item => item.level === 'log' || item.level === 'info');
  return previewLogs.value.filter(item => item.level === consoleFilter.value);
});
function formatLogClock(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const picker = ref(null);
const explorerEl = ref(null);
const treeScrollEl = ref(null);
const editing = ref(null); // { kind, node, content, parent, initial }
const searchBox = ref(null);
const searching = ref(false);
const uploadBaseDir = ref('');

// 右键菜单状态（无 menuTitle；支持再次右键直接切换并重定位，不弹出浏览器原生菜单）
const ctxMenu = ref(null); // { x, y, node, kind: 'file'|'dir'|'bg'|'trash' }
const ctxMenuEl = ref(null);
const tabCtxMenu = ref(null); // { x, y, tab }
const tabCtxMenuEl = ref(null);

// 拖拽状态
const dragOverBg = ref(false);
const dragOverDirId = ref('');

// 图片查看器缩放状态（默认原始大小 100%）
const imgScale = ref(1);
const imgFit = ref(false);
const imgNatural = ref({ width: 0, height: 0 });
const imgStageEl = ref(null);

watch(() => active.value?.id, () => {
  imgScale.value = 1;
  imgFit.value = false;
  imgNatural.value = { width: 0, height: 0 };
});

function onImageLoad(event) {
  const el = event.target;
  imgNatural.value = { width: el.naturalWidth || 0, height: el.naturalHeight || 0 };
}

function zoomImage(delta) {
  imgFit.value = false;
  const next = Math.max(0.1, Math.min(8, Math.round((imgScale.value + delta) * 100) / 100));
  imgScale.value = next;
}

function resetImageActual() {
  imgFit.value = false;
  imgScale.value = 1;
}

function toggleImageFit() {
  imgFit.value = !imgFit.value;
}

function onImageWheel(event) {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  zoomImage(event.deltaY < 0 ? 0.15 : -0.15);
}

const imageStyle = computed(() => {
  if (imgFit.value) return { maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto', objectFit: 'contain' };
  if (imgNatural.value.width > 0) {
    return {
      width: `${Math.round(imgNatural.value.width * imgScale.value)}px`,
      height: `${Math.round(imgNatural.value.height * imgScale.value)}px`,
      maxWidth: 'none',
      maxHeight: 'none',
    };
  }
  return { maxWidth: 'none', maxHeight: 'none' };
});

const rows = computed(() => {
  const edit = editing.value;
  if (!edit || edit.node) return visible.value;
  const items = [...visible.value];
  const index = edit.parent ? items.findIndex(item => item.path === edit.parent) : -1;
  const depth = edit.parent ? edit.parent.split('/').length : 0;
  items.splice(index + 1, 0, { id: 'draft', path: edit.initial, kind: edit.kind, depth });
  return items;
});

function rowIcon(node) {
  return getFileIcon(node, node.kind === 'dir' && expanded.has(node.path));
}

function canPreviewNode(node) {
  if (!node || node.id === 'draft' || node.kind !== 'file' || node.deleted) return false;
  return canPreview(node) || (ext(node) === 'html' && !readonly.value);
}

function openNodePreview(node) {
  if (!canPreviewNode(node)) return;
  selectSingle(node);
  const targetMode = ext(node) === 'html' ? 'run' : 'preview';
  open(node, undefined, undefined, { preview: true, mode: targetMode }).catch(warn);
}

function previewTab(tab) {
  if (!tab || !canPreviewNode(tab)) return;
  if (active.value !== tab) focus(tab);
  if (ext(tab) === 'html') runPage().catch(warn);
  else display('preview');
}

function tabIcon(tab) {
  if (tab?.kind === 'settings') return { icon: 'settings', color: '' };
  if (tab?.kind === 'mcp-log') return { icon: 'activity', color: '' };
  return getFileIcon(tab, false);
}

function openFileByPath(filePath) {
  const node = tree.value.find(item => !item.deleted && item.path === filePath);
  if (!node) {
    showToast(`未找到文件：${filePath}`);
    return;
  }
  open(node, undefined, undefined, { preview: false }).catch(warn);
}

function onMcpChanged(cfg) {
  mcpEnabled.value = Boolean(cfg?.enabled);
}

function formatMcpTime(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function begin(kind, node = null, content = '', customParent = null) {
  layout.left = true;
  layout.view = 'files';
  trash.value = false;
  let parent = '';
  if (node) {
    const slash = node.path.lastIndexOf('/');
    parent = slash >= 0 ? node.path.slice(0, slash) : '';
  } else {
    search.value = '';
    parent = customParent !== null ? customParent : prefix.value.slice(0, -1);
    if (parent) expanded.add(parent);
  }
  const baseName = node ? node.path.split('/').pop() : '';
  editing.value = { kind, node, content, parent, initial: baseName };
}

async function commitPath(inputName) {
  const cleanName = String(inputName || '').trim();
  const { node, kind, content, parent } = editing.value;
  if (node) {
    const targetPath = parent ? `${parent}/${cleanName}` : cleanName;
    if (targetPath !== node.path) await modify(node, 'move', targetPath, { undoKind: 'rename' });
  } else {
    const targetPath = parent ? `${parent}/${cleanName}` : cleanName;
    await create(kind, targetPath, content);
  }
}

function toggleSearch(show) {
  searching.value = show;
  if (!show) search.value = '';
  else nextTick(() => searchBox.value?.select());
}

watch(() => state.fileRequest, request => { if (request?.search) toggleSearch(true); });
watch([space, trash], () => {
  editing.value = null;
  ctxMenu.value = null;
  tabCtxMenu.value = null;
  toggleSearch(false);
});

const hits = ref([]);
const nextHit = ref(null);
watch([search, space, trash], () => { hits.value = []; nextHit.value = null; });

async function searchText(cursor = 0) {
  const query = search.value;
  const id = space.value;
  if (!query) return;
  const result = await apiRequest(`/api/workspaces/${id}/search?q=${encodeURIComponent(query)}&cursor=${cursor}`);
  if (query !== search.value || id !== space.value) return;
  hits.value = cursor ? hits.value.concat(result.items) : result.items;
  nextHit.value = result.cursor;
}

const rendered = computed(() => {
  const text = active.value?.text || '';
  if (mode.value !== 'preview') return {};
  if (ext(active.value) === 'md') return { markdown: text };
  if (ext(active.value) === 'csv') return { rows: tryParseSimpleCsv(text) };
  if (ext(active.value) === 'svg') return { url: svgImage(text) };
  try { return { text: JSON.stringify(JSON.parse(text), null, 2) }; } catch { return { text }; }
});

async function removeChat() {
  const ok = await showConfirm('删除当前聊天及消息？项目文件和时间线将保留。', {
    title: '删除聊天',
    confirmText: '删除',
    cancelText: '取消',
    defaultIndex: 1,
    danger: true,
  });
  if (!ok) return;
  const id = state.activeChatId;
  await apiRequest(`/api/chats/${id}`, { method: 'DELETE' });
  state.chats = state.chats.filter(chat => chat.id !== id);
  startNewChat();
  delete state.draftsMap[id];
}

function resize(event, side) {
  const handle = event.currentTarget;
  handle.setPointerCapture(event.pointerId);
  handle.onpointermove = move => {
    if (side === 'left') layout.explorer = Math.max(190, Math.min(innerWidth * 0.34, move.clientX));
    else if (side === 'right') layout.assistant = Math.max(300, Math.min(innerWidth * 0.48, innerWidth - move.clientX));
    else if (side === 'timeline') {
      const box = explorerEl.value?.getBoundingClientRect();
      if (!box) return;
      const next = Math.round(box.bottom - move.clientY);
      layout.timelineHeight = Math.max(80, Math.min(Math.round(box.height * 0.72), next));
    } else if (side === 'console') {
      const box = editorPaneEl.value?.getBoundingClientRect();
      if (!box) return;
      const next = Math.round(box.bottom - move.clientY);
      layout.consoleHeight = Math.max(80, Math.min(Math.round(box.height * 0.65), next));
    }
  };
  handle.onlostpointercapture = () => { handle.onpointermove = null; };
}

function formatShortTime(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function triggerUpload(targetDir = '') {
  uploadBaseDir.value = targetDir;
  picker.value?.click();
}

async function upload(event) {
  const files = [...(event.target.files || [])];
  event.target.value = '';
  if (!files.length) return;
  try {
    await uploadBatch({ files: files.map(file => ({ file, relativePath: file.name })) }, uploadBaseDir.value || prefix.value.slice(0, -1));
  } catch (err) {
    warn(err);
  } finally {
    uploadBaseDir.value = '';
  }
}

async function locate(entry) {
  if (!project.value) await leave();
  await openConversation(entry.conversation);
  layout.view = 'ai';
  layout.right = true;
  document.getElementById(entry.message)?.scrollIntoView();
}

function inspect(original) {
  diff.value = { original, modified: active.value.text };
  display('diff');
}

function switchMobileView(view) {
  layout.view = view;
  if (view === 'files') {
    layout.sideTab = 'files';
    layout.left = true;
  } else if (view === 'mcp') {
    layout.sideTab = 'mcp';
    layout.left = true;
    mcpUnread.value = 0;
    loadMcpLogs();
  } else if (view === 'ai') {
    layout.right = true;
  }
}

const mobileTabs = computed(() => (
  project.value
    ? [
        { key: 'ai', label: '聊天' },
        { key: 'files', label: '文件' },
        { key: 'mcp', label: 'MCP' },
        { key: 'edit', label: '编辑' },
      ]
    : [
        { key: 'files', label: '文件' },
        { key: 'edit', label: '编辑' },
      ]
));

// ===== 文件树单选/多选（Ctrl/Cmd 切换，Shift 范围选择）、单击预览 / 双击正式打开 =====
function scrollRowIntoView(nodeId) {
  if (!nodeId || !treeScrollEl.value) return;
  nextTick(() => {
    const el = treeScrollEl.value?.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  });
}

function onRowClick(event, node) {
  if (node.id === 'draft') return;
  explorerEl.value?.focus({ preventScroll: true });
  if (event?.ctrlKey || event?.metaKey) {
    toggleSelect(node);
    return;
  }
  if (event?.shiftKey) {
    selectRange(node, visible.value);
    return;
  }
  selectSingle(node);
  if (node.kind === 'dir') {
    open(node).catch(warn);
  } else {
    open(node, undefined, undefined, { preview: true }).catch(warn);
  }
}

function onRowDblClick(node) {
  if (node.id === 'draft' || node.kind === 'dir') return;
  selectSingle(node);
  open(node, undefined, undefined, { preview: false }).catch(warn);
}

function onTreeBgDblClick() {
  if (!space.value || readonly.value || trash.value || editing.value) return;
  clearSelection();
  begin('file', null, '', '');
}

// ===== 右键菜单（支持在菜单已打开时再次右键无缝切换目标） =====
function positionContextMenu(x, y) {
  ctxMenu.value = { ...ctxMenu.value, x, y };
  nextTick(() => {
    const el = ctxMenuEl.value;
    if (!el || !ctxMenu.value) return;
    const w = el.offsetWidth || 190;
    const h = el.offsetHeight || 200;
    const nextX = Math.max(6, Math.min(window.innerWidth - w - 6, x));
    const nextY = Math.max(6, Math.min(window.innerHeight - h - 6, y));
    if (ctxMenu.value.x !== nextX || ctxMenu.value.y !== nextY) {
      ctxMenu.value.x = nextX;
      ctxMenu.value.y = nextY;
    }
  });
}

function openContextMenu(event, node = null) {
  if (!space.value) return;
  event.preventDefault();
  event.stopPropagation();
  if (node?.id === 'draft') return;
  tabCtxMenu.value = null;
  if (node) {
    if (!selectedIds.value.includes(node.id)) selectSingle(node);
  } else {
    clearSelection();
  }
  const kind = trash.value ? 'trash' : node ? (node.kind === 'dir' ? 'dir' : 'file') : 'bg';
  ctxMenu.value = { x: event.clientX, y: event.clientY, node: node || null, kind };
  positionContextMenu(event.clientX, event.clientY);
}

function openTabContextMenu(event, tab) {
  if (!tab) return;
  event.preventDefault();
  event.stopPropagation();
  ctxMenu.value = null;
  tabCtxMenu.value = { x: event.clientX, y: event.clientY, tab };
  nextTick(() => {
    const el = tabCtxMenuEl.value;
    if (!el || !tabCtxMenu.value) return;
    const w = el.offsetWidth || 190;
    const h = el.offsetHeight || 220;
    tabCtxMenu.value.x = Math.max(6, Math.min(window.innerWidth - w - 6, event.clientX));
    tabCtxMenu.value.y = Math.max(6, Math.min(window.innerHeight - h - 6, event.clientY));
  });
}

function onTabBackdropContextMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  tabCtxMenu.value = null;
  nextTick(() => {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const tabEl = target?.closest?.('[data-tab-id]');
    if (tabEl) {
      const tabId = tabEl.getAttribute('data-tab-id');
      const tab = tabs.value.find(item => item.id === tabId);
      if (tab) openTabContextMenu(event, tab);
    }
  });
}

function handleTabCtxAction(action) {
  const menu = tabCtxMenu.value;
  const tab = menu?.tab;
  tabCtxMenu.value = null;
  if (!tab) return;
  const idx = tabs.value.indexOf(tab);
  switch (action) {
    case 'close':
      closeTab(tab).catch(warn);
      break;
    case 'closeOthers':
      closeTabs(tabs.value.filter(item => item !== tab)).catch(warn);
      break;
    case 'closeRight':
      if (idx >= 0) closeTabs(tabs.value.slice(idx + 1)).catch(warn);
      break;
    case 'closeSaved':
      closeTabs(tabs.value.filter(item => !dirty(item))).catch(warn);
      break;
    case 'closeAll':
      closeTabs([...tabs.value]).catch(warn);
      break;
    case 'pin':
      pinTab(tab);
      break;
    case 'copyPath':
      copyToClipboard(tab.path).then(() => showToast('已复制路径')).catch(warn);
      break;
    case 'revealTree':
      revealInTree(tab);
      break;
    case 'revealExplorer':
      revealInExplorer(tab).catch(warn);
      break;
  }
}

function onBackdropContextMenu(event) {
  event.preventDefault();
  event.stopPropagation();
  const prev = ctxMenu.value;
  ctxMenu.value = null;
  // 查找光标下方的真实元素，如果仍在文件树内则直接为新目标弹出右键菜单
  nextTick(() => {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    if (!target || !treeScrollEl.value?.contains(target)) {
      if (prev && explorerEl.value?.contains(target)) {
        openContextMenu(event, null);
      }
      return;
    }
    const rowEl = target.closest?.('[data-node-id]');
    if (rowEl) {
      const nodeId = rowEl.getAttribute('data-node-id');
      const node = tree.value.find(item => item.id === nodeId) || null;
      openContextMenu(event, node);
    } else {
      openContextMenu(event, null);
    }
  });
}

function closeContextMenu() {
  ctxMenu.value = null;
}

function ctxTargetDir() {
  if (ctxMenu.value?.node?.kind === 'dir') return ctxMenu.value.node.path;
  if (ctxMenu.value?.node) {
    const slash = ctxMenu.value.node.path.lastIndexOf('/');
    return slash >= 0 ? ctxMenu.value.node.path.slice(0, slash) : '';
  }
  return '';
}

function handleCtxAction(action) {
  const menu = ctxMenu.value;
  const node = menu?.node;
  const targetDir = ctxTargetDir();
  ctxMenu.value = null;
  if (!space.value) return;
  switch (action) {
    case 'open':
      if (node) open(node, undefined, undefined, { preview: false }).catch(warn);
      break;
    case 'preview':
      if (node) open(node, undefined, undefined, { preview: true, mode: 'preview' }).catch(warn);
      break;
    case 'newFile':
      begin('file', null, '', targetDir);
      break;
    case 'newDir':
      begin('dir', null, '', targetDir);
      break;
    case 'upload':
      triggerUpload(targetDir);
      break;
    case 'copy': {
      const nodesToCopy = selectedNodes.value.length ? selectedNodes.value : (node ? [node] : []);
      if (nodesToCopy.length) {
        clipboard.value = { mode: 'copy', nodes: nodesToCopy };
        showToast(nodesToCopy.length === 1 ? '已复制' : `已复制 ${nodesToCopy.length} 项`);
      }
      break;
    }
    case 'cut': {
      const nodesToCut = selectedNodes.value.length ? selectedNodes.value : (node ? [node] : []);
      if (nodesToCut.length) {
        clipboard.value = { mode: 'cut', nodes: nodesToCut };
        showToast(nodesToCut.length === 1 ? '已剪切' : `已剪切 ${nodesToCut.length} 项`);
      }
      break;
    }
    case 'paste':
      pasteInto(targetDir).catch(warn);
      break;
    case 'undo':
      undoTreeOp().catch(warn);
      break;
    case 'redo':
      redoTreeOp().catch(warn);
      break;
    case 'rename':
      if (node) begin(node.kind, node);
      break;
    case 'trash': {
      const targets = selectedNodes.value.length ? selectedNodes.value : (node ? [node] : []);
      if (targets.length) trashWithConfirm(targets).catch(warn);
      break;
    }
    case 'restore':
      if (node) modify(node, 'restore').catch(warn);
      break;
    case 'attach':
      if (node) {
        open(node, undefined, undefined, { preview: false }).then(() => {
          if (active.value?.id === node.id) attach(active.value);
        }).catch(warn);
      }
      break;
    case 'download':
      if (node) {
        const a = document.createElement('a');
        a.href = fileUrl(node) + '&download=1';
        a.download = node.path.split('/').pop();
        a.click();
      }
      break;
    case 'setUploadDir':
      if (node?.kind === 'dir') {
        state.directory = state.directory === node.path ? '' : node.path;
        showToast(state.directory ? `已设为聊天上传目录：${node.path}` : '已取消聊天上传目录');
      }
      break;
    case 'refresh':
      refresh().catch(warn);
      break;
    case 'search':
      toggleSearch(true);
      break;
    case 'toggleTrash':
      trash.value = !trash.value;
      selected.value = null;
      break;
    case 'revealExplorer':
      revealInExplorer(node || null).catch(warn);
      break;
  }
}

// ===== 文件树键盘快捷键（含多选、范围选择、移动/重命名撤销重做） =====
function handleTreeKeydown(event) {
  if (editing.value || event.target.closest('input, textarea, select')) return;
  if (!space.value) return;
  const list = visible.value;
  const idx = selected.value ? list.findIndex(item => item.id === selected.value.id) : -1;
  const node = idx >= 0 ? list[idx] : null;
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();

  if (event.key === 'Escape') {
    if (ctxMenu.value) {
      event.preventDefault();
      ctxMenu.value = null;
    } else if (clipboard.value?.mode === 'cut') {
      clipboard.value = null;
    } else if (selectedIds.value.length > 1) {
      event.preventDefault();
      if (node) selectSingle(node);
      else clearSelection();
    }
    return;
  }
  if (mod && key === 'z') {
    event.preventDefault();
    if (event.shiftKey) redoTreeOp().catch(warn);
    else undoTreeOp().catch(warn);
    return;
  }
  if (mod && key === 'y') {
    event.preventDefault();
    redoTreeOp().catch(warn);
    return;
  }
  if (mod && key === 'a') {
    event.preventDefault();
    selectAllVisible();
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    const next = list[Math.min(list.length - 1, idx + 1)];
    if (next) {
      if (event.shiftKey) selectRange(next, list);
      else selectSingle(next);
      scrollRowIntoView(next.id);
    }
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    const prev = list[Math.max(0, idx <= 0 ? 0 : idx - 1)];
    if (prev) {
      if (event.shiftKey) selectRange(prev, list);
      else selectSingle(prev);
      scrollRowIntoView(prev.id);
    }
    return;
  }
  if (event.key === 'Home' && list.length) {
    event.preventDefault();
    const first = list[0];
    if (event.shiftKey) selectRange(first, list);
    else selectSingle(first);
    scrollRowIntoView(first.id);
    return;
  }
  if (event.key === 'End' && list.length) {
    event.preventDefault();
    const last = list[list.length - 1];
    if (event.shiftKey) selectRange(last, list);
    else selectSingle(last);
    scrollRowIntoView(last.id);
    return;
  }
  if (event.key === 'ArrowRight' && node?.kind === 'dir' && !trash.value) {
    event.preventDefault();
    if (!expanded.has(node.path)) expanded.add(node.path);
    else if (list[idx + 1]?.path.startsWith(node.path + '/')) {
      selectSingle(list[idx + 1]);
      scrollRowIntoView(list[idx + 1].id);
    }
    return;
  }
  if (event.key === 'ArrowLeft' && node && !trash.value) {
    event.preventDefault();
    if (node.kind === 'dir' && expanded.has(node.path)) {
      expanded.delete(node.path);
    } else {
      const slash = node.path.lastIndexOf('/');
      if (slash >= 0) {
        const parentPath = node.path.slice(0, slash);
        const parentNode = list.find(item => item.path === parentPath);
        if (parentNode) {
          selectSingle(parentNode);
          scrollRowIntoView(parentNode.id);
        }
      }
    }
    return;
  }
  if (event.key === 'Enter' && node) {
    event.preventDefault();
    open(node, undefined, undefined, { preview: false }).catch(warn);
    return;
  }
  if (event.key === 'F2' && node && !readonly.value && !trash.value) {
    event.preventDefault();
    begin(node.kind, node);
    return;
  }
  if (event.key === 'Delete' && selectedNodes.value.length && !readonly.value && !trash.value) {
    event.preventDefault();
    trashWithConfirm(selectedNodes.value).catch(warn);
    return;
  }
  if (mod && key === 'c' && selectedNodes.value.length && !trash.value) {
    event.preventDefault();
    clipboard.value = { mode: 'copy', nodes: [...selectedNodes.value] };
    showToast(selectedNodes.value.length === 1 ? '已复制' : `已复制 ${selectedNodes.value.length} 项`);
    return;
  }
  if (mod && key === 'x' && selectedNodes.value.length && !readonly.value && !trash.value) {
    event.preventDefault();
    clipboard.value = { mode: 'cut', nodes: [...selectedNodes.value] };
    showToast(selectedNodes.value.length === 1 ? '已剪切' : `已剪切 ${selectedNodes.value.length} 项`);
    return;
  }
}

// ===== 剪贴板粘贴文件（支持截图/外部文件，重名自动递增） =====
async function handlePaste(event) {
  if (!space.value || readonly.value || trash.value) return;
  if (event.target.closest('input, textarea, select, .monaco-editor')) return;
  const items = [...(event.clipboardData?.items || [])];
  const files = items
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter(Boolean);
  if (files.length) {
    event.preventDefault();
    try {
      const targetDir = prefix.value.slice(0, -1);
      await uploadBatch({ files: files.map(file => ({ file, relativePath: file.name || 'paste.bin' })) }, targetDir);
    } catch (err) {
      warn(err);
    }
    return;
  }
  if (clipboard.value) {
    event.preventDefault();
    pasteInto(prefix.value.slice(0, -1)).catch(warn);
  }
}

// ===== 拖拽上传（外部文件 & 非空文件夹）以及多选内部移动 =====
const INTERNAL_DRAG_TYPE = 'application/x-litechat-node';

function onRowDragStart(event, node) {
  if (readonly.value || trash.value || node.id === 'draft') {
    event.preventDefault();
    return;
  }
  if (!selectedIds.value.includes(node.id)) {
    selectSingle(node);
  }
  const ids = selectedIds.value.length ? selectedIds.value : [node.id];
  event.dataTransfer.setData(INTERNAL_DRAG_TYPE, JSON.stringify(ids));
  event.dataTransfer.effectAllowed = 'move';
}

function onTreeDragOver(event) {
  if (readonly.value || trash.value || !space.value) return;
  event.preventDefault();
  dragOverBg.value = true;
}

function onTreeDragLeave(event) {
  if (!treeScrollEl.value?.contains(event.relatedTarget)) {
    dragOverBg.value = false;
    dragOverDirId.value = '';
  }
}

function onRowDragOver(event, node) {
  if (readonly.value || trash.value) return;
  if (node.kind !== 'dir') return;
  event.preventDefault();
  event.stopPropagation();
  dragOverDirId.value = node.id;
  dragOverBg.value = false;
}

async function handleDrop(event, targetDirNode = null) {
  dragOverBg.value = false;
  dragOverDirId.value = '';
  if (readonly.value || trash.value || !space.value) return;
  event.preventDefault();
  event.stopPropagation();

  const targetDir = targetDirNode?.kind === 'dir' ? targetDirNode.path : '';
  const rawInternal = event.dataTransfer?.getData(INTERNAL_DRAG_TYPE);
  if (rawInternal) {
    let ids = [];
    try {
      const parsed = JSON.parse(rawInternal);
      ids = Array.isArray(parsed) ? parsed : [rawInternal];
    } catch {
      ids = [rawInternal];
    }
    const sources = ids
      .map(id => tree.value.find(item => item.id === id && !item.deleted))
      .filter(Boolean);
    if (!sources.length) return;
    try {
      await moveNodes(sources, targetDir, { undoKind: 'move' });
    } catch (err) {
      warn(err);
    }
    return;
  }

  try {
    const dropped = await collectDroppedEntries(event.dataTransfer);
    if (!dropped.files.length && !dropped.dirs.length) return;
    await uploadBatch(dropped, targetDir);
  } catch (err) {
    warn(err);
  }
}

function handleGlobalKeydown(event) {
  if (event.key === 'Escape') {
    if (ctxMenu.value) ctxMenu.value = null;
    if (tabCtxMenu.value) tabCtxMenu.value = null;
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalKeydown);
});
</script>

<template>
  <section class="ide" :data-view="layout.view" @paste="handlePaste">
    <!-- 移动端顶部切换栏（桌面端隐藏；项目内默认显示聊天） -->
    <header class="mobile-ide-bar">
      <button class="ico" title="返回 LiteChat" aria-label="返回 LiteChat" @click="leave().catch(warn)">
        <Icon name="back" :size="20" />
      </button>
      <div class="mobile-view-tabs" role="tablist" aria-label="项目视图切换">
        <button
          v-for="tab in mobileTabs"
          :key="tab.key"
          type="button"
          role="tab"
          :aria-selected="layout.view === tab.key"
          :class="{ active: layout.view === tab.key }"
          @click="switchMobileView(tab.key)"
        >
          <span>{{ tab.label }}</span>
          <i v-if="tab.key === 'edit' && state.dirtyPaths.length" class="mobile-tab-dot" aria-label="有未保存文件"></i>
          <i v-if="tab.key === 'mcp' && mcpUnread > 0" class="mobile-tab-dot" aria-label="有新的 MCP 操作"></i>
        </button>
      </div>
      <button v-if="project" class="ico" title="项目设置" aria-label="项目设置" @click="openSettingsTab">
        <Icon name="settings" :size="19" />
      </button>
      <span v-else class="mobile-bar-spacer"></span>
    </header>

    <div class="ide-body">
      <!-- 仿 VS Code 左侧纵向图标工具栏（返回、文件树、MCP 记录；项目设置排到最后） -->
      <nav class="activity-bar" aria-label="工作台工具栏">
        <button class="activity-btn" title="返回 LiteChat" aria-label="返回 LiteChat" @click="leave().catch(warn)">
          <Icon name="back" :size="26" />
        </button>
        <button
          class="activity-btn"
          :class="{ active: layout.left && layout.sideTab === 'files' }"
          title="文件树"
          aria-label="切换文件树"
          :aria-pressed="layout.left && layout.sideTab === 'files'"
          @click="toggleSideTab('files')"
        >
          <Icon name="files" :size="26" />
        </button>
        <button
          v-if="project"
          class="activity-btn"
          :class="{ active: layout.left && layout.sideTab === 'mcp' }"
          title="MCP 操作记录"
          aria-label="切换 MCP 操作记录"
          :aria-pressed="layout.left && layout.sideTab === 'mcp'"
          @click="toggleSideTab('mcp')"
        >
          <Icon name="activity" :size="26" />
          <span v-if="mcpUnread > 0" class="activity-badge" :aria-label="`${mcpUnread} 条新记录`">{{ mcpUnread > 9 ? '9+' : mcpUnread }}</span>
        </button>
        <button
          v-if="project"
          class="activity-btn activity-btn-bottom"
          :class="{ active: active?.kind === 'settings' }"
          title="项目设置"
          aria-label="项目设置"
          @click="openSettingsTab"
        >
          <Icon name="settings" :size="25" />
        </button>
      </nav>

      <div
        v-if="layout.left"
        ref="explorerEl"
        class="explorer"
        tabindex="0"
        :style="{ width: layout.explorer + 'px' }"
        @keydown="layout.sideTab === 'files' && handleTreeKeydown($event)"
      >
        <!-- MCP 操作记录侧栏 -->
        <template v-if="project && layout.sideTab === 'mcp'">
          <div class="explorer-head">
            <strong class="ell grow">MCP 操作记录</strong>
            <span class="mcp-dot-state" :class="{ 'is-on': mcpEnabled }" :title="mcpEnabled ? 'MCP Server 已启用' : 'MCP Server 未启用'"></span>
            <button class="ico" title="刷新记录" aria-label="刷新记录" @click="loadMcpLogs"><Icon name="retry" :size="15" /></button>
            <button class="ico" title="清空记录" aria-label="清空记录" :disabled="!mcpLogs.length" @click="clearMcpLogs().catch(warn)"><Icon name="trash" :size="15" /></button>
          </div>
          <div class="mcp-log-scroll">
            <button
              v-for="item in mcpLogs"
              :key="item.id"
              type="button"
              class="mcp-log-row"
              :class="{ chosen: active?.kind === 'mcp-log' && active?.logId === item.id, [`is-${item.status}`]: true }"
              @click="openMcpLogTab(item)"
            >
              <div class="mcp-log-row-top">
                <span class="mcp-status-dot" :class="`is-${item.status}`"></span>
                <strong class="ell grow">{{ item.toolName || item.method }}</strong>
                <span class="mcp-log-time">{{ formatMcpTime(item.createdAt) }}</span>
              </div>
              <div class="mcp-log-row-sub">
                <span class="ell grow">{{ item.clientIp || '未知来源' }}</span>
                <span>{{ item.durationMs }}ms</span>
              </div>
            </button>
            <div v-if="!mcpLogs.length && !mcpLoading" class="mcp-log-empty">
              <p class="muted">{{ mcpEnabled ? '暂无远程 AI 调用记录' : '当前项目尚未启用 MCP Server' }}</p>
              <button v-if="!mcpEnabled" type="button" class="btn" @click="openSettingsTab">前往项目设置</button>
            </div>
            <p v-if="mcpLoading && !mcpLogs.length" class="empty">正在加载…</p>
          </div>
        </template>

        <!-- 文件树侧栏 -->
        <template v-else>
        <div class="explorer-head">
          <strong class="ell grow">{{ trash ? '回收站' : (project?.name || current?.name || '资料空间') }}</strong>
          <button v-if="trash" class="ico" title="返回目录" aria-label="返回目录" @click="trash = false; selected = null"><Icon name="back" :size="16" /></button>
        </div>

        <div v-if="!project" class="explorer-space-select">
          <select class="input" :value="space" @change="choose($event.target.value).catch(warn); $event.target.value = space">
            <option value="">全部资料空间</option>
            <option v-for="item in spaces" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
        </div>

        <template v-if="space">
          <input hidden multiple type="file" ref="picker" @change="upload" />

          <div v-if="searching" class="explorer-search" @keydown.esc.stop="toggleSearch(false)">
            <input id="fileSearch" ref="searchBox" v-model="search" class="input" type="search" placeholder="搜索文件或路径" @keydown.enter="!trash && searchText().catch(warn)" />
            <button v-if="!trash" class="ico" title="搜索正文" @click="searchText().catch(warn)"><Icon name="arrow" :size="15" /></button>
            <button class="ico" title="关闭搜索" @click="toggleSearch(false)"><Icon name="close" :size="15" /></button>
          </div>

          <div v-if="hits.length" class="search-hits">
            <button
              v-for="hit in hits"
              :key="hit.nodeId + ':' + hit.line"
              class="ell"
              @click="open(tree.find(node => node.id === hit.nodeId), hit.version, hit.line, { preview: false }).then(() => display('edit')).catch(warn)"
            >{{ hit.path }} {{ hit.line ? `:${hit.line} ${hit.excerpt}` : '' }}</button>
            <button v-if="nextHit" @click="searchText(nextHit).catch(warn)">更多结果</button>
          </div>

          <div
            ref="treeScrollEl"
            class="tree-scroll"
            :class="{ 'is-drop-target': dragOverBg }"
            @click.self="clearSelection()"
            @dblclick.self="onTreeBgDblClick"
            @contextmenu.self="openContextMenu($event, null)"
            @dragover="onTreeDragOver"
            @dragleave="onTreeDragLeave"
            @drop="handleDrop($event, null)"
          >
            <div
              v-for="node in rows"
              :key="node.id"
              :data-node-id="node.id"
              class="tree-row"
              :class="{
                chosen: selectedIds.includes(node.id) || selected?.id === node.id,
                'is-focused': selected?.id === node.id && selectedIds.length > 1,
                'is-cut': clipboard?.mode === 'cut' && (clipboard?.nodes || (clipboard?.node ? [clipboard.node] : [])).some(item => item.id === node.id),
                'is-drop-dir': dragOverDirId === node.id,
              }"
              :draggable="node.id !== 'draft' && !readonly && !trash && !editing"
              @click="onRowClick($event, node)"
              @dblclick="onRowDblClick(node)"
              @contextmenu="openContextMenu($event, node)"
              @dragstart="onRowDragStart($event, node)"
              @dragover="onRowDragOver($event, node)"
              @drop="handleDrop($event, node)"
            >
              <span
                class="tree-entry"
                :style="{ paddingLeft: `${search.trim() || trash ? 6 : 6 + (node.depth ?? 0) * 14}px` }"
                :title="node.path"
              >
                <span class="tree-chev">
                  <Icon
                    v-if="node.kind === 'dir' && !search.trim() && !trash"
                    :name="expanded.has(node.path) ? 'chev' : 'right'"
                    :size="13"
                  />
                </span>
                <Icon
                  class="tree-file-icon"
                  :name="rowIcon(node).icon"
                  :size="16"
                  :style="rowIcon(node).color ? { color: rowIcon(node).color } : undefined"
                />
                <PathInput
                  v-if="editing && (editing.node?.id || 'draft') === node.id"
                  :key="editing.kind + ':' + (editing.node?.id || editing.parent)"
                  :initial="editing.initial"
                  :kind="editing.kind"
                  :inline="true"
                  :submit="commitPath"
                  @done="editing = null"
                  @cancel="editing = null"
                />
                <span v-else class="ell tree-label">{{ search.trim() || trash ? node.path : node.path.split('/').pop() }}</span>
              </span>
              <button
                v-if="canPreviewNode(node) && !trash && !editing"
                type="button"
                class="ico tree-preview-btn"
                title="预览"
                aria-label="预览"
                @click.stop="openNodePreview(node)"
                @dblclick.stop
              ><Icon name="eye" :size="14" /></button>
              <button
                v-if="trash && !readonly && node.id !== 'draft'"
                class="ico tree-restore-btn"
                title="恢复"
                @click.stop="modify(node, 'restore').catch(warn)"
              ><Icon name="retry" :size="14" /></button>
            </div>
            <p class="empty" v-if="!rows.length" @dblclick="onTreeBgDblClick" @contextmenu="openContextMenu($event, null)">{{ search ? '未找到文件' : trash ? '回收站为空' : '空目录' }}</p>
          </div>

          <button v-if="prefix && !readonly" class="ell upload-dir-bar" @click="state.directory = state.directory === selected.path ? '' : selected.path">
            {{ state.directory === selected.path ? '取消上传目录' : '聊天上传到 ' + prefix }}
          </button>

          <div
            v-if="active"
            class="timeline"
            :class="{ 'is-collapsed': !layout.timelineOpen }"
            :style="layout.timelineOpen ? { height: layout.timelineHeight + 'px' } : undefined"
          >
            <div v-if="layout.timelineOpen" class="timeline-grip" @pointerdown="resize($event, 'timeline')"></div>
            <button
              type="button"
              class="timeline-head"
              :aria-expanded="layout.timelineOpen"
              @click="layout.timelineOpen = !layout.timelineOpen"
            >
              <Icon :name="layout.timelineOpen ? 'chev' : 'right'" :size="13" />
              <b>时间线</b>
              <span class="ell muted grow">{{ active.path }}</span>
            </button>
            <div v-if="layout.timelineOpen" class="timeline-scroll">
              <div
                v-for="(entry, index) in timeline"
                :key="entry.version"
                class="timeline-row"
                :title="`${labels[entry.action] || entry.action} · ${entry.actor} · ${new Date(entry.created).toLocaleString()} · ${entry.path}`"
                @click="compare(entry, entry.version === active.version ? timeline[index + 1] : null).catch(warn)"
              >
                <span class="timeline-text ell grow">
                  <span>{{ labels[entry.action] || entry.action }} · {{ entry.actor }}</span>
                  <span class="timeline-time">{{ formatShortTime(entry.created) }}</span>
                </span>
                <button v-if="entry.conversation" title="定位原消息" class="ico timeline-locate" @click.stop="locate(entry).catch(warn)"><Icon name="chat" :size="13" /></button>
              </div>
              <button v-if="timeline.length && timeline.length % 50 === 0" class="timeline-more" @click="getHistory(true).catch(warn)">更早记录</button>
              <p v-if="!timeline.length" class="timeline-empty">暂无记录</p>
            </div>
          </div>
        </template>

        <div v-else class="tree-scroll">
          <div v-for="item in spaces" :key="item.id" class="tree-row" @click="choose(item.id).catch(warn)">
            <span class="tree-entry"><Icon :name="item.project ? 'folderClosed' : 'chat'" :size="16" /><span class="ell tree-label">{{ item.name }}</span></span>
          </div>
          <p v-if="!spaces.length" class="empty">暂无资料空间</p>
        </div>
        </template>

        <div class="ide-grip" @pointerdown="resize($event, 'left')"></div>
      </div>

      <div class="editor-area">
        <!-- 顶部标签栏与右侧集成工具栏（含图片缩放工具图标按钮） -->
        <div class="editor-header" v-if="tabs.length">
          <div class="file-tabs">
            <div
              v-for="tab in tabs"
              :key="tab.id"
              :data-tab-id="tab.id"
              class="file-tab"
              :class="{ chosen: active === tab, 'is-preview': tab.preview, 'is-pinned': tab.pinned }"
              :title="tab.path"
              @click="focus(tab)"
              @dblclick.stop="promoteTab(tab)"
              @contextmenu="openTabContextMenu($event, tab)"
              @mousedown.middle.prevent
              @auxclick.middle.prevent="closeTab(tab).catch(warn)"
            >
              <Icon
                class="tab-icon"
                :name="tabIcon(tab).icon"
                :size="14"
                :style="tabIcon(tab).color ? { color: tabIcon(tab).color } : undefined"
              />
              <span class="tab-label ell">{{ tab.path.split('/').pop() }}</span>
              <span v-if="dirty(tab)" class="tab-dirty" aria-label="未保存">●</span>
              <button
                v-if="tab.pinned"
                type="button"
                class="tab-pin"
                title="已固定（点击取消固定）"
                aria-label="取消固定标签"
                @click.stop="pinTab(tab)"
                @dblclick.stop
              ><Icon name="pin" :size="13" /></button>
              <button
                v-else
                type="button"
                class="tab-close"
                title="关闭文件"
                aria-label="关闭文件"
                @click.stop="closeTab(tab).catch(warn)"
                @dblclick.stop
              ><Icon name="close" :size="13" /></button>
            </div>
          </div>

          <div v-if="active && isFileTab(active)" class="tab-tools">
            <!-- 图片查看器工具按钮（纯图标，悬浮显示文字） -->
            <template v-if="image(active)">
              <button class="ico" title="缩小" aria-label="缩小" @click="zoomImage(-0.2)"><Icon name="zoomOut" :size="16" /></button>
              <span class="zoom-label">{{ imgFit ? '适应' : Math.round(imgScale * 100) + '%' }}</span>
              <button class="ico" title="放大" aria-label="放大" @click="zoomImage(0.2)"><Icon name="zoomIn" :size="16" /></button>
              <button class="ico" :class="{ chosen: !imgFit && imgScale === 1 }" title="原始大小 (100%)" aria-label="原始大小" @click="resetImageActual"><Icon name="actualSize" :size="16" /></button>
              <button class="ico" :class="{ chosen: imgFit }" title="适应窗口" aria-label="适应窗口" @click="toggleImageFit"><Icon name="fitScreen" :size="16" /></button>
            </template>

            <!-- 源码 / 预览 单按钮切换（HTML 与 md/svg/csv/json 统一使用预览与源码图标切换） -->
            <template v-else-if="ext(active) === 'html' && !active.deleted">
              <button
                v-if="mode === 'run'"
                class="ico"
                title="编辑源码"
                aria-label="编辑源码"
                @click="display('edit')"
              ><Icon name="code" :size="16" /></button>
              <button
                v-else-if="!readonly"
                class="ico"
                title="预览"
                aria-label="预览"
                @click="runPage().catch(warn)"
              ><Icon name="eye" :size="16" /></button>
            </template>

            <template v-else-if="canPreview(active)">
              <button
                v-if="mode === 'preview'"
                class="ico"
                title="编辑源码"
                aria-label="编辑源码"
                @click="display('edit')"
              ><Icon name="code" :size="16" /></button>
              <button
                v-else
                class="ico"
                title="预览"
                aria-label="预览"
                @click="display('preview')"
              ><Icon name="eye" :size="16" /></button>
            </template>

            <button
              v-if="!readonly && !active.deleted && (project || space === state.activeChatId)"
              class="ico"
              :title="active.selection ? '引用选区' : '附加到聊天'"
              :aria-label="active.selection ? '引用选区' : '附加到聊天'"
              @click="attach(active)"
            ><Icon name="attach" :size="16" /></button>

            <a class="ico" :href="fileUrl(active) + '&download=1'" title="下载" aria-label="下载"><Icon name="download" :size="16" /></a>
          </div>
        </div>

        <div v-if="active?.conflict" class="conflict-bar" role="alert">
          <div class="conflict-msg">
            <Icon name="info" :size="15" />
            <span>{{ active.conflict.deleted ? '此文件已在外部被删除，当前保留了你的未保存修改' : '此文件已在外部被修改，当前存在未保存的本地更改' }}</span>
          </div>
          <div class="conflict-actions">
            <button v-if="!active.conflict.deleted" type="button" class="conflict-btn" @click="inspect(active.conflict.text)">对比差异</button>
            <button v-if="!active.conflict.deleted" type="button" class="conflict-btn" @click="resolveConflict('discard').catch(warn)">加载外部版本</button>
            <button type="button" class="conflict-btn is-primary" @click="resolveConflict('overwrite').catch(warn)">{{ active.conflict.deleted ? '重新保存到磁盘' : '覆盖保存' }}</button>
            <button v-if="!active.conflict.deleted" type="button" class="conflict-btn" @click="resolveConflict('merge').catch(warn)">更新基线继续编辑</button>
            <button type="button" class="conflict-btn" @click="begin('file', null, active.text)">另存为</button>
          </div>
        </div>
        <div v-else-if="active?.deleted && !trash" class="conflict-bar" role="status">
          <div class="conflict-msg">
            <Icon name="info" :size="15" />
            <span>此文件已被外部删除</span>
          </div>
          <div class="conflict-actions">
            <button v-if="!readonly && !image(active) && !binary(active)" type="button" class="conflict-btn is-primary" @click="create('file', active.path, active.text).catch(warn)">重新保存到磁盘</button>
            <button type="button" class="conflict-btn" @click="closeTab(active).catch(warn)">关闭标签</button>
          </div>
        </div>

        <div ref="editorPaneEl" class="editor-pane">
          <ProjectSettingsTab
            v-if="active?.kind === 'settings' && project"
            :project="project"
            @mcp-changed="onMcpChanged"
          />

          <McpLogTab
            v-else-if="active?.kind === 'mcp-log' && project"
            :project-id="project.id"
            :log-id="active.logId"
            :initial-log="active.log"
            @open-file="openFileByPath"
          />

          <template v-for="tab in tabs" :key="tab.id">
            <CodeEditor
              v-if="isFileTab(tab) && !image(tab) && !binary(tab)"
              v-show="tab === active && mode === 'edit'"
              v-model="tab.text"
              :language="language(tab)"
              :line="tab.line"
              :readonly="readonly || !!tab.deleted"
              :previewable="canPreviewNode(tab)"
              @position="tab.position = $event"
              @selection="tab.selection = $event"
              @save="save(tab).catch(warn)"
              @preview="previewTab(tab)"
            />
          </template>

          <div v-if="mode === 'diff' && diff" class="comparison">
            <div class="ide-bar wrap">
              <button class="ico" title="关闭对比" @click="display('edit')"><Icon name="back" /></button>
              <template v-if="diff.before">
                <select :value="diff.before.version" @change="compare(timeline.find(entry => entry.version === $event.target.value), diff.after).catch(warn)">
                  <option v-for="entry in timeline" :key="entry.version" :value="entry.version">{{ entry.path }} · {{ entry.seq }}</option>
                </select>
                <span>与</span>
                <select :value="diff.after.version" @change="compare(diff.before, timeline.find(entry => entry.version === $event.target.value)).catch(warn)">
                  <option v-for="entry in timeline" :key="entry.version" :value="entry.version">{{ entry.seq }} · {{ labels[entry.action] || entry.action }}</option>
                </select>
                <button v-if="!readonly && !active.deleted" class="btn" @click="revert().catch(warn)">还原左侧版本</button>
              </template>
              <b v-else>变更对比</b>
            </div>
            <div v-if="diff.before && image(diff.before)" class="image-diff">
              <img :src="fileUrl(diff.before)" />
              <img :src="fileUrl(diff.after)" />
            </div>
            <CodeEditor v-else :model-value="diff.modified" :compare="diff.original" :language="language(active)" readonly />
          </div>

          <template v-else-if="active && isFileTab(active)">
            <div v-if="image(active)" ref="imgStageEl" class="image-stage" @wheel="onImageWheel">
              <img
                class="workspace-image"
                :style="imageStyle"
                :src="fileUrl(active)"
                :alt="active.path"
                @load="onImageLoad"
              />
            </div>
            <div v-else-if="binary(active)" class="ide-empty">
              <Icon :name="tabIcon(active).icon" :size="42" :style="tabIcon(active).color ? { color: tabIcon(active).color } : undefined" />
              <strong>{{ active.path.split('/').pop() }}</strong>
              <span class="muted">二进制文件（{{ formatFileSize(active.size) }}），不支持文本编辑</span>
              <a class="btn" :href="fileUrl(active) + '&download=1'"><Icon name="download" :size="16" />下载文件</a>
            </div>
            <div v-else-if="mode === 'preview'" class="ide-preview" :class="{ 'is-markdown': rendered.markdown != null }">
              <MarkdownView v-if="rendered.markdown != null" :source="rendered.markdown" show-outline />
              <table v-else-if="rendered.rows">
                <tr v-for="(row, index) in rendered.rows" :key="index">
                  <td v-for="(cell, col) in row" :key="col">{{ cell }}</td>
                </tr>
              </table>
              <div v-else-if="rendered.url" class="image-stage">
                <img class="workspace-image" :src="rendered.url" />
              </div>
              <pre v-else>{{ rendered.text || active.text }}</pre>
            </div>
            <template v-else-if="mode === 'run'">
              <iframe
                ref="frame"
                sandbox="allow-scripts allow-forms allow-popups allow-downloads allow-modals allow-presentation allow-pointer-lock"
                referrerpolicy="no-referrer"
                :srcdoc="page"
                title="运行预览"
              ></iframe>
              <div
                class="preview-console"
                :class="{ 'is-collapsed': !layout.consoleOpen }"
                :style="layout.consoleOpen ? { height: layout.consoleHeight + 'px' } : undefined"
              >
                <div v-if="layout.consoleOpen" class="console-grip" @pointerdown="resize($event, 'console')"></div>
                <div class="console-head">
                  <button
                    type="button"
                    class="console-toggle"
                    :aria-expanded="layout.consoleOpen"
                    @click="layout.consoleOpen = !layout.consoleOpen"
                  >
                    <Icon :name="layout.consoleOpen ? 'chev' : 'right'" :size="13" />
                    <b>输出</b>
                    <span v-if="consoleCounts.error" class="console-badge is-error">{{ consoleCounts.error }} 错误</span>
                    <span v-if="consoleCounts.warn" class="console-badge is-warn">{{ consoleCounts.warn }} 警告</span>
                    <span v-if="!consoleCounts.error && !consoleCounts.warn && consoleCounts.log" class="console-badge">{{ consoleCounts.log }} 日志</span>
                  </button>
                  <div v-if="layout.consoleOpen" class="console-tools">
                    <button type="button" class="console-filter" :class="{ active: consoleFilter === 'all' }" @click="consoleFilter = 'all'">全部 {{ consoleCounts.total }}</button>
                    <button type="button" class="console-filter" :class="{ active: consoleFilter === 'error' }" @click="consoleFilter = 'error'">错误 {{ consoleCounts.error }}</button>
                    <button type="button" class="console-filter" :class="{ active: consoleFilter === 'warn' }" @click="consoleFilter = 'warn'">警告 {{ consoleCounts.warn }}</button>
                    <button type="button" class="console-filter" :class="{ active: consoleFilter === 'log' }" @click="consoleFilter = 'log'">日志 {{ consoleCounts.log }}</button>
                    <button type="button" class="ico" title="清空输出" aria-label="清空输出" :disabled="!previewLogs.length" @click="clearPreviewLogs"><Icon name="trash" :size="13" /></button>
                  </div>
                </div>
                <div v-if="layout.consoleOpen" class="console-scroll">
                  <div
                    v-for="item in filteredPreviewLogs"
                    :key="item.id"
                    class="console-row"
                    :class="`is-${item.level}`"
                  >
                    <span class="console-time">{{ formatLogClock(item.time) }}</span>
                    <span class="console-level">{{ item.level === 'error' ? '错误' : item.level === 'warn' ? '警告' : item.level === 'info' ? '信息' : '日志' }}</span>
                    <pre class="console-text">{{ item.text }}</pre>
                  </div>
                  <p v-if="!filteredPreviewLogs.length" class="console-empty">暂无输出</p>
                </div>
              </div>
            </template>
          </template>

          <div v-else-if="!active" class="ide-empty">
            <Icon name="code" :size="42" />
            <strong>{{ project?.name || current?.name || '资料空间' }}</strong>
            <div class="row wrap">
              <button v-if="space" class="btn mobile-only-btn" @click="switchMobileView('files')"><Icon name="folderClosed" :size="16" />浏览文件</button>
              <button v-if="space && !readonly" class="btn" @click="begin('file')"><Icon name="plus" :size="16" />新建文件</button>
            </div>
          </div>
        </div>

        <div v-if="active && isFileTab(active)" class="ide-status">
          <span class="ell grow">{{ active.deleted ? '回收站' : active.conflict ? '冲突' : dirty(active) ? '未保存' : '已保存' }} · {{ formatFileSize(active.size) }}<template v-if="image(active) && imgNatural.width"> · {{ imgNatural.width }}×{{ imgNatural.height }}</template></span>
          <span v-if="!image(active) && !binary(active)">行 {{ active.position.lineNumber }} 列 {{ active.position.column }} · {{ language(active) }} · UTF-8 · {{ active.text.includes('\r\n') ? 'CRLF' : 'LF' }}</span>
        </div>
      </div>

      <div v-if="project" v-show="layout.right" class="ide-ai" :style="{ width: layout.assistant + 'px' }">
        <div class="ide-grip" @pointerdown="resize($event, 'right')"></div>
        <div class="ide-bar">
          <select class="input grow" aria-label="项目聊天" :value="state.activeChatId" @change="openConversation($event.target.value)">
            <option value="" disabled>新聊天</option>
            <option v-for="chat in state.chats" :key="chat.id" :value="chat.id">{{ chat.title }}</option>
          </select>
          <button class="ico" title="新建项目聊天" @click="startNewChat"><Icon name="plus" /></button>
          <button v-if="state.activeChatId" class="ico" title="删除聊天" @click="removeChat().catch(warn)"><Icon name="trash" /></button>
        </div>
        <slot />
      </div>
    </div>

    <!-- 自定义文件树右键菜单（无 menuTitle，支持再次右键重定位） -->
    <Teleport to="body">
      <div
        v-if="ctxMenu"
        class="ctx-backdrop"
        @click="closeContextMenu"
        @contextmenu="onBackdropContextMenu"
      >
        <div
          ref="ctxMenuEl"
          class="ctx-menu"
          role="menu"
          :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
          @click.stop
          @contextmenu.prevent.stop
        >
          <template v-if="ctxMenu.kind === 'trash'">
            <button v-if="!readonly && ctxMenu.node" class="ctx-item" @click="handleCtxAction('restore')"><span>恢复</span></button>
            <div v-if="!readonly && ctxMenu.node" class="ctx-sep"></div>
            <button class="ctx-item" @click="handleCtxAction('toggleTrash')"><span>返回目录</span></button>
          </template>
          <template v-else-if="selectedIds.length > 1 && (ctxMenu.kind === 'file' || ctxMenu.kind === 'dir')">
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('copy')"><span>复制 ({{ selectedIds.length }} 项)</span><kbd>Ctrl+C</kbd></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('cut')"><span>剪切 ({{ selectedIds.length }} 项)</span><kbd>Ctrl+X</kbd></button>
            <div v-if="!readonly" class="ctx-sep"></div>
            <button v-if="!readonly" class="ctx-item is-danger" @click="handleCtxAction('trash')"><span>移入回收站 ({{ selectedIds.length }} 项)</span><kbd>Delete</kbd></button>
            <template v-if="!readonly && (undoStack.length || redoStack.length)">
              <div class="ctx-sep"></div>
              <button v-if="undoStack.length" class="ctx-item" @click="handleCtxAction('undo')"><span>撤销{{ undoStack.at(-1)?.kind === 'rename' ? '重命名' : '移动' }}</span><kbd>Ctrl+Z</kbd></button>
              <button v-if="redoStack.length" class="ctx-item" @click="handleCtxAction('redo')"><span>重做{{ redoStack.at(-1)?.kind === 'rename' ? '重命名' : '移动' }}</span><kbd>Ctrl+Y</kbd></button>
            </template>
          </template>
          <template v-else-if="ctxMenu.kind === 'file'">
            <button class="ctx-item" @click="handleCtxAction('open')"><span>打开</span><kbd>Enter</kbd></button>
            <button v-if="canPreview(ctxMenu.node)" class="ctx-item" @click="handleCtxAction('preview')"><span>预览</span></button>
            <button v-if="!readonly && (project || space === state.activeChatId)" class="ctx-item" @click="handleCtxAction('attach')"><span>附加到聊天</span></button>
            <button v-if="state.canRevealInExplorer" class="ctx-item" @click="handleCtxAction('revealExplorer')"><span>在资源管理器中打开</span></button>
            <button class="ctx-item" @click="handleCtxAction('download')"><span>下载</span></button>
            <div class="ctx-sep"></div>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('copy')"><span>复制</span><kbd>Ctrl+C</kbd></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('cut')"><span>剪切</span><kbd>Ctrl+X</kbd></button>
            <div v-if="!readonly" class="ctx-sep"></div>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('rename')"><span>重命名</span><kbd>F2</kbd></button>
            <button v-if="!readonly" class="ctx-item is-danger" @click="handleCtxAction('trash')"><span>移入回收站</span><kbd>Delete</kbd></button>
          </template>
          <template v-else-if="ctxMenu.kind === 'dir'">
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('newFile')"><span>新建文件</span></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('newDir')"><span>新建文件夹</span></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('upload')"><span>上传文件</span></button>
            <button v-if="!readonly && clipboard" class="ctx-item" @click="handleCtxAction('paste')"><span>粘贴</span><kbd>Ctrl+V</kbd></button>
            <div v-if="!readonly" class="ctx-sep"></div>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('setUploadDir')"><span>{{ state.directory === ctxMenu.node?.path ? '取消上传目录' : '设为聊天上传目录' }}</span></button>
            <button v-if="state.canRevealInExplorer" class="ctx-item" @click="handleCtxAction('revealExplorer')"><span>在资源管理器中打开</span></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('copy')"><span>复制</span><kbd>Ctrl+C</kbd></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('cut')"><span>剪切</span><kbd>Ctrl+X</kbd></button>
            <div v-if="!readonly" class="ctx-sep"></div>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('rename')"><span>重命名</span><kbd>F2</kbd></button>
            <button v-if="!readonly" class="ctx-item is-danger" @click="handleCtxAction('trash')"><span>删除文件夹</span><kbd>Delete</kbd></button>
          </template>
          <template v-else>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('newFile')"><span>新建文件</span></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('newDir')"><span>新建文件夹</span></button>
            <button v-if="!readonly" class="ctx-item" @click="handleCtxAction('upload')"><span>上传文件</span></button>
            <button v-if="!readonly && clipboard" class="ctx-item" @click="handleCtxAction('paste')"><span>粘贴</span><kbd>Ctrl+V</kbd></button>
            <div class="ctx-sep"></div>
            <button class="ctx-item" @click="handleCtxAction('search')"><span>搜索文件</span><kbd>Ctrl+K</kbd></button>
            <button v-if="state.canRevealInExplorer" class="ctx-item" @click="handleCtxAction('revealExplorer')"><span>在资源管理器中打开</span></button>
            <button class="ctx-item" @click="handleCtxAction('toggleTrash')"><span>回收站</span></button>
            <button class="ctx-item" @click="handleCtxAction('refresh')"><span>刷新</span></button>
            <template v-if="!readonly && (undoStack.length || redoStack.length)">
              <div class="ctx-sep"></div>
              <button v-if="undoStack.length" class="ctx-item" @click="handleCtxAction('undo')"><span>撤销{{ undoStack.at(-1)?.kind === 'rename' ? '重命名' : '移动' }}</span><kbd>Ctrl+Z</kbd></button>
              <button v-if="redoStack.length" class="ctx-item" @click="handleCtxAction('redo')"><span>重做{{ redoStack.at(-1)?.kind === 'rename' ? '重命名' : '移动' }}</span><kbd>Ctrl+Y</kbd></button>
            </template>
          </template>
        </div>
      </div>

      <!-- 编辑器标签右键菜单 -->
      <div
        v-if="tabCtxMenu"
        class="ctx-backdrop"
        @click="tabCtxMenu = null"
        @contextmenu="onTabBackdropContextMenu"
      >
        <div
          ref="tabCtxMenuEl"
          class="ctx-menu"
          role="menu"
          :style="{ left: tabCtxMenu.x + 'px', top: tabCtxMenu.y + 'px' }"
          @click.stop
          @contextmenu.prevent.stop
        >
          <button class="ctx-item" :disabled="tabCtxMenu.tab?.pinned" @click="handleTabCtxAction('close')"><span>关闭</span></button>
          <button class="ctx-item" :disabled="!tabs.some(t => t !== tabCtxMenu.tab && !t.pinned)" @click="handleTabCtxAction('closeOthers')"><span>关闭其他</span></button>
          <button class="ctx-item" :disabled="!tabs.slice(tabs.indexOf(tabCtxMenu.tab) + 1).some(t => !t.pinned)" @click="handleTabCtxAction('closeRight')"><span>关闭右侧</span></button>
          <button class="ctx-item" :disabled="!tabs.some(t => !dirty(t) && !t.pinned)" @click="handleTabCtxAction('closeSaved')"><span>关闭已保存</span></button>
          <button class="ctx-item" :disabled="!tabs.some(t => !t.pinned)" @click="handleTabCtxAction('closeAll')"><span>关闭全部</span></button>
          <div class="ctx-sep"></div>
          <button class="ctx-item" @click="handleTabCtxAction('pin')"><span>{{ tabCtxMenu.tab?.pinned ? '取消固定' : '固定标签' }}</span></button>
          <template v-if="isFileTab(tabCtxMenu.tab)">
            <button class="ctx-item" @click="handleTabCtxAction('copyPath')"><span>复制相对路径</span></button>
            <button class="ctx-item" @click="handleTabCtxAction('revealTree')"><span>在文件树中定位</span></button>
            <button v-if="state.canRevealInExplorer" class="ctx-item" @click="handleTabCtxAction('revealExplorer')"><span>在资源管理器中打开</span></button>
          </template>
        </div>
      </div>
    </Teleport>
  </section>
</template>

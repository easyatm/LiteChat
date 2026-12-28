import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { apiRequest as api } from './api.js';
import { showConfirm, showUnsavedDialog } from './dialog.js';
import { closeLibrary, showToast, state, switchProject, watchSpace } from './store.js';
import { bundlePage, loadFile } from './preview.js';

export const isFileTab = tab => !tab?.kind || tab.kind === 'file';
export const dirty = tab => isFileTab(tab) && !tab.binary && !image(tab) && tab.text !== tab.base;
export const image = file => Boolean(file?.mime?.startsWith('image/'));
export const binary = file => {
  const m = file?.mime || '';
  return m === 'application/octet-stream' || /^(audio|video|font|application\/(pdf|zip|gzip|x-tar|x-7z|vnd\.rar))/.test(m);
};
export const ext = file => {
  const name = String(file?.path || '').split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
};
export const language = tab => ({
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  md: 'markdown', markdown: 'markdown',
  svg: 'xml', xml: 'xml',
  html: 'html', htm: 'html',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  json: 'json', jsonc: 'json',
}[ext(tab)] || 'plaintext');
export const canPreview = tab => tab && !image(tab) && !binary(tab) && ['svg', 'md', 'csv', 'json'].includes(ext(tab));
export const warn = error => showToast(error?.message || '操作失败');
export const labels = {
  create: '创建', save: '保存', upload: '上传', copy: '复制', template: '模板导入',
  move: '移动', trash: '移入回收站', restore: '恢复', revert: '还原',
  tool: '工具产出', output: '助手生成',
  external_save: '外部修改', external_create: '外部创建', external_delete: '外部删除', external_mkdir: '外部建目录',
};

const textOf = async file => (image(file) || binary(file)) ? '' : (await loadFile(file)).text();
const STORAGE_PREFIX = 'litechat_wb:';

function readStored(spaceId) {
  if (!spaceId) return null;
  try {
    return JSON.parse(localStorage.getItem(STORAGE_PREFIX + spaceId) || 'null');
  } catch {
    return null;
  }
}

function writeStored(spaceId, data) {
  if (!spaceId) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + spaceId, JSON.stringify(data));
  } catch {
    // 存储配额不足时忽略，避免阻塞编辑
  }
}

/**
 * 递归读取 DataTransferItem / FileSystemEntry 列表（支持外部拖入非空文件夹与任意文件）
 */
export async function collectDroppedEntries(dataTransfer) {
  const files = [];
  const dirs = [];
  const items = [...(dataTransfer?.items || [])];
  const entries = items
    .map(item => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length) {
    const walkEntry = async (entry, parentPath) => {
      const relPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        files.push({ file, relativePath: relPath });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const children = [];
        let batch;
        do {
          batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          children.push(...batch);
        } while (batch.length > 0);
        if (!children.length) {
          dirs.push(relPath);
        } else {
          for (const child of children) {
            await walkEntry(child, relPath);
          }
        }
      }
    };
    for (const entry of entries) {
      await walkEntry(entry, '');
    }
    return { files, dirs };
  }

  for (const file of [...(dataTransfer?.files || [])]) {
    files.push({ file, relativePath: file.name });
  }
  return { files, dirs };
}

export function useWorkbench() {
  const project = computed(() => state.project);
  const spaces = ref([]);
  const space = ref(project.value?.id || state.libraryScopeConvId);
  const current = computed(() => spaces.value.find(item => item.id === space.value));
  const readonly = computed(() => !!current.value?.readOnly);
  const tree = ref([]);
  const tabs = ref([]);
  const active = ref(null);
  const selected = ref(null);
  const selectedIds = ref([]);
  const selectionAnchorId = ref('');
  const undoStack = ref([]);
  const redoStack = ref([]);
  const expanded = reactive(new Set());
  const search = ref('');
  const trash = ref(false);
  const timeline = ref([]);
  const diff = ref(null);
  const mode = ref('edit');
  const page = ref('');
  const frame = ref(null);
  const runtimeError = ref('');
  const previewLogs = ref([]);
  let previewLogSeq = 0;
  function clearPreviewLogs() {
    previewLogs.value = [];
    runtimeError.value = '';
  }
  const clipboard = ref(null); // { mode: 'copy' | 'cut', nodes: [] }
  const selectedNodes = computed(() => {
    const idSet = new Set(selectedIds.value);
    const items = tree.value.filter(item => idSet.has(item.id) && Boolean(item.deleted) === trash.value);
    if (items.length) return items;
    if (selected.value && !selected.value.deleted === !trash.value) {
      const live = tree.value.find(item => item.id === selected.value.id);
      return live ? [live] : [];
    }
    return [];
  });

  function filterTopLevelNodes(nodes = []) {
    const sorted = [...nodes].sort((a, b) => a.path.length - b.path.length);
    const kept = [];
    for (const node of sorted) {
      if (kept.some(parent => parent.kind === 'dir' && node.path.startsWith(parent.path + '/'))) continue;
      kept.push(node);
    }
    return kept;
  }

  function selectSingle(node) {
    if (!node) {
      selected.value = null;
      selectedIds.value = [];
      selectionAnchorId.value = '';
      return;
    }
    selected.value = node;
    selectedIds.value = [node.id];
    selectionAnchorId.value = node.id;
  }

  function toggleSelect(node) {
    if (!node) return;
    const exists = selectedIds.value.includes(node.id);
    if (exists) {
      selectedIds.value = selectedIds.value.filter(id => id !== node.id);
      if (selected.value?.id === node.id) {
        const lastId = selectedIds.value.at(-1);
        selected.value = tree.value.find(item => item.id === lastId) || null;
      }
    } else {
      selectedIds.value = [...selectedIds.value, node.id];
      selected.value = node;
    }
    selectionAnchorId.value = node.id;
  }

  function selectRange(node, list = visible.value) {
    if (!node) return;
    const anchor = selectionAnchorId.value || selected.value?.id || node.id;
    const aIdx = list.findIndex(item => item.id === anchor);
    const bIdx = list.findIndex(item => item.id === node.id);
    if (aIdx < 0 || bIdx < 0) {
      selectSingle(node);
      return;
    }
    const start = Math.min(aIdx, bIdx);
    const end = Math.max(aIdx, bIdx);
    selectedIds.value = list.slice(start, end + 1).filter(item => item.id !== 'draft').map(item => item.id);
    selected.value = node;
    if (!selectionAnchorId.value) selectionAnchorId.value = anchor;
  }

  function selectAllVisible() {
    const ids = visible.value.filter(item => item.id !== 'draft').map(item => item.id);
    selectedIds.value = ids;
    if (ids.length && !ids.includes(selected.value?.id)) {
      selected.value = tree.value.find(item => item.id === ids[0]) || null;
    }
  }

  function clearSelection() {
    selected.value = null;
    selectedIds.value = [];
    selectionAnchorId.value = '';
  }

  function pushUndo(entry) {
    if (!entry?.items?.length) return;
    undoStack.value.push(entry);
    if (undoStack.value.length > 50) undoStack.value.splice(0, undoStack.value.length - 50);
    redoStack.value = [];
  }

  function syncMovedPaths(oldPath, newPath) {
    reveal(newPath);
    const renamed = name => name === oldPath || name.startsWith(oldPath + '/') ? newPath + name.slice(oldPath.length) : name;
    for (const name of [...expanded]) {
      const next = renamed(name);
      if (next !== name) {
        expanded.delete(name);
        expanded.add(next);
      }
    }
    for (const tab of tabs.value) {
      if (!isFileTab(tab)) continue;
      const nextPath = renamed(tab.path);
      if (nextPath !== tab.path) tab.path = nextPath;
    }
    if (space.value === (state.project?.id || state.activeChatId)) {
      state.directory = renamed(state.directory);
    }
  }
  const isMobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches;
  const layout = reactive({
    left: true,
    right: true,
    sideTab: 'files', // 'files' | 'mcp'
    view: project.value ? 'ai' : 'files',
    explorer: 252,
    assistant: 380,
    timelineOpen: true,
    timelineHeight: 190,
    consoleOpen: false,
    consoleHeight: 180,
  });
  // 项目独立 MCP Server 状态与远程调用实时日志
  const mcpLogs = ref([]);
  const mcpUnread = ref(0);
  const mcpEnabled = ref(false);
  const mcpLoading = ref(false);
  const url = computed(() => `/api/workspaces/${space.value}/nodes`);
  const prefix = computed(() => selected.value?.kind === 'dir' && !selected.value.deleted ? selected.value.path + '/' : '');

  const visible = computed(() => {
    const query = search.value.trim().toLowerCase();
    const compareNodes = (a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      const aName = a.path.slice(a.path.lastIndexOf('/') + 1);
      const bName = b.path.slice(b.path.lastIndexOf('/') + 1);
      return aName.localeCompare(bName, 'zh-CN', { numeric: true, sensitivity: 'base' });
    };
    if (query || trash.value) {
      return tree.value
        .filter(node => Boolean(node.deleted) === trash.value && node.path.toLowerCase().includes(query))
        .sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
          return a.path.localeCompare(b.path, 'zh-CN', { numeric: true, sensitivity: 'base' });
        })
        .map(node => ({ ...node, depth: 0 }));
    }
    const byParent = new Map();
    for (const node of tree.value) {
      if (node.deleted) continue;
      const slash = node.path.lastIndexOf('/');
      const parent = slash >= 0 ? node.path.slice(0, slash) : '';
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(node);
    }
    const out = [];
    const visited = new Set();
    const visit = (parent, depth) => {
      const children = byParent.get(parent);
      if (!children) return;
      children.sort(compareNodes);
      for (const node of children) {
        if (visited.has(node.id)) continue;
        visited.add(node.id);
        out.push({ ...node, depth });
        if (node.kind === 'dir' && expanded.has(node.path)) {
          visit(node.path, depth + 1);
        }
      }
    };
    visit('', 0);
    return out;
  });

  let refreshEpoch = 0;
  let refreshPromise = null;
  let refreshQueued = false;
  let treeLoadedFor = '';
  let lastTreeSig = '';
  let runPageSeq = 0;
  let timer;
  let persistTimer;
  let stopped = false;
  let restoring = false;
  let restored = false;

  function persist() {
    // 未完成首次恢复前严禁写入，避免刷新页面竞态把已保存状态覆盖为空数组
    if (!space.value || !restored || restoring) return;
    writeStored(space.value, {
      expanded: [...expanded],
      tabs: tabs.value.filter(isFileTab).map(tab => ({
        id: tab.id,
        path: tab.path,
        preview: Boolean(tab.preview),
        pinned: Boolean(tab.pinned),
        viewMode: ['edit', 'preview', 'run'].includes(tab.viewMode) ? tab.viewMode : 'edit',
        line: tab.line || 1,
        position: tab.position || { lineNumber: 1, column: 1 },
        dirty: dirty(tab),
        text: dirty(tab) ? tab.text : undefined,
        base: dirty(tab) ? tab.base : undefined,
        version: tab.version,
      })),
      active: isFileTab(active.value) ? (active.value?.id || null) : null,
      mode: mode.value === 'diff' ? (active.value?.viewMode || 'edit') : mode.value,
      layout: { ...layout },
    });
  }

  function schedulePersist() {
    if (!restored || restoring) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(persist, 180);
  }

  function display(next) {
    page.value = '';
    runtimeError.value = '';
    mode.value = next;
    if (active.value && ['edit', 'preview', 'run'].includes(next)) {
      active.value.viewMode = next;
      schedulePersist();
    }
  }

  function defaultViewMode(tab) {
    if (!tab || image(tab) || binary(tab)) return 'edit';
    const previewExts = project.value ? ['svg', 'csv', 'json'] : ['md', 'svg', 'csv', 'json'];
    return previewExts.includes(ext(tab)) ? 'preview' : 'edit';
  }

  function focus(tab, preferredMode, switchView = true) {
    // 若点击的是当前已激活的标签且未显式指定模式，直接保留当前视图与内容，不重复加载或重置模式
    if (tab && active.value === tab && !preferredMode) {
      if (switchView) layout.view = 'edit';
      return;
    }
    active.value = tab || null;
    if (tab && !isFileTab(tab)) {
      page.value = '';
      runtimeError.value = '';
      mode.value = 'edit';
      timeline.value = [];
      if (switchView) layout.view = 'edit';
      return;
    }
    if (tab) {
      selected.value = tree.value.find(item => item.id === tab.id) || null;
      const candidate = preferredMode || tab.viewMode || defaultViewMode(tab);
      const nextMode = candidate === 'run' && (ext(tab) !== 'html' || dirty(tab)) ? 'edit' : candidate;
      if (nextMode === 'run') {
        tab.viewMode = 'run';
        runPage().catch(err => {
          display('edit');
          warn(err);
        });
      } else {
        display(nextMode);
      }
      if (switchView) layout.view = 'edit';
    } else {
      display('edit');
    }
    getHistory().catch(warn);
    schedulePersist();
  }

  function openSettingsTab() {
    if (!project.value) return;
    let tab = tabs.value.find(item => item.kind === 'settings');
    if (!tab) {
      tab = reactive({
        id: '__project_settings__',
        kind: 'settings',
        path: '项目设置',
        binary: false,
        preview: false,
      });
      tabs.value.push(tab);
    }
    focus(tab, undefined, true);
  }

  function openMcpLogTab(log) {
    if (!project.value || !log?.id) return;
    const id = '__mcp_log__';
    const path = 'MCP 操作记录';
    let tab = tabs.value.find(item => item.kind === 'mcp-log');
    if (!tab) {
      tab = reactive({
        id,
        kind: 'mcp-log',
        logId: log.id,
        log,
        path,
        binary: false,
        preview: false,
      });
      tabs.value.push(tab);
    } else {
      tab.logId = log.id;
      tab.log = log;
      tab.path = path;
    }
    focus(tab, undefined, true);
  }

  async function loadMcpStatus() {
    if (!project.value) return;
    try {
      const cfg = await api(`/api/projects/${project.value.id}/mcp`);
      mcpEnabled.value = Boolean(cfg.enabled);
    } catch {
      // 忽略静默探测失败
    }
  }

  async function loadMcpLogs() {
    if (!project.value) return;
    mcpLoading.value = true;
    try {
      const res = await api(`/api/projects/${project.value.id}/mcp/logs?limit=100`);
      mcpLogs.value = Array.isArray(res.logs) ? res.logs : [];
    } catch (err) {
      warn(err);
    } finally {
      mcpLoading.value = false;
    }
  }

  async function clearMcpLogs() {
    if (!project.value) return;
    const ok = await showConfirm('确定清空当前项目的全部远程 MCP 调用记录？', {
      title: '清空操作记录',
      confirmText: '清空',
      cancelText: '取消',
      defaultIndex: 1,
      danger: true,
    });
    if (!ok) return;
    await api(`/api/projects/${project.value.id}/mcp/logs`, { method: 'DELETE' });
    mcpLogs.value = [];
    mcpUnread.value = 0;
  }

  function toggleSideTab(nextTab) {
    if (layout.left && layout.sideTab === nextTab) {
      layout.left = false;
      return;
    }
    layout.sideTab = nextTab;
    layout.left = true;
    if (nextTab === 'mcp') {
      mcpUnread.value = 0;
      layout.view = 'mcp';
      loadMcpLogs();
    } else {
      layout.view = 'files';
    }
  }

  function promoteTab(tab) {
    if (tab && tab.preview) {
      tab.preview = false;
      schedulePersist();
    }
  }

  function pinTab(tab) {
    if (!tab) return;
    tab.pinned = !tab.pinned;
    if (tab.pinned && tab.preview) tab.preview = false;
    schedulePersist();
  }

  async function getHistory(more = false) {
    const tab = active.value;
    if (!more) timeline.value = [];
    if (!tab || !isFileTab(tab)) return;
    const cursor = more ? timeline.value.at(-1)?.seq : '';
    const result = await api(`/api/files/${tab.id}/history?cursor=${cursor}`);
    if (tab === active.value) timeline.value = more ? [...timeline.value, ...result.entries] : result.entries;
  }

  async function open(node, version, line, options = {}) {
    if (!node) throw new Error('文件不存在');
    if (node.kind === 'dir') {
      selected.value = node;
      if (expanded.has(node.path)) expanded.delete(node.path);
      else expanded.add(node.path);
      schedulePersist();
      return;
    }
    if (node.space !== space.value) return;
    const wantPreview = Boolean(options.preview);
    let tab = tabs.value.find(item => item.id === node.id);
    if (tab) {
      // 如果双击打开已有预览标签，则固定它
      if (!wantPreview && tab.preview) {
        tab.preview = false;
        schedulePersist();
      }
      // 已经是当前打开/预览中的文件且无需跳转行号或对比版本时，不重新加载、不重置视图
      if (active.value === tab && !version && !line && !options.mode) {
        selected.value = node;
        if (options.switchView !== false) layout.view = 'edit';
        return;
      }
    } else {
      const isBin = binary(node);
      const isImg = image(node);
      const text = (isBin || isImg) ? '' : await textOf(node);
      if (node.space !== space.value || stopped) return;
      tab = tabs.value.find(item => item.id === node.id);
      if (!tab) {
        const nextTab = reactive({
          ...node,
          text,
          base: text,
          binary: isBin,
          preview: wantPreview,
          viewMode: options.mode || defaultViewMode(node),
          selection: '',
          position: { lineNumber: 1, column: 1 },
        });
        // 预览模式下复用当前未被修改的预览标签
        if (wantPreview) {
          const previewIdx = tabs.value.findIndex(item => item.preview && !dirty(item));
          if (previewIdx >= 0) tabs.value.splice(previewIdx, 1, nextTab);
          else tabs.value.push(nextTab);
        } else {
          tabs.value.push(nextTab);
        }
        tab = nextTab;
      }
    }
    if (line) tab.line = line;
    focus(tab, options.mode, options.switchView !== false);
    if (version && version !== tab.version) await compare({ version, path: node.path, mime: node.mime });
    schedulePersist();
  }

  async function runRefresh(epoch, targetSpace) {
    let ok = false;
    do {
      refreshQueued = false;
      if (stopped || epoch !== refreshEpoch || targetSpace !== space.value) return false;
      const rows = [];
      let cursor = 0;
      do {
        const result = await api(`/api/workspaces/${targetSpace}/nodes?cursor=${cursor}`);
        if (stopped || epoch !== refreshEpoch || targetSpace !== space.value) return false;
        rows.push(...result.nodes);
        cursor = result.cursor;
      } while (cursor);
      tree.value = rows;
      treeLoadedFor = targetSpace;
      ok = true;
      const nextTreeSig = rows.map(item => `${item.id}:${item.version}:${item.deleted ? 1 : 0}`).join('|');
      const treeChanged = Boolean(lastTreeSig) && nextTreeSig !== lastTreeSig;
      lastTreeSig = nextTreeSig;
      selected.value = rows.find(item => item.id === selected.value?.id) || null;
      const validIds = new Set(rows.map(item => item.id));
      selectedIds.value = selectedIds.value.filter(id => validIds.has(id));
      if (!selectedIds.value.length && selected.value) selectedIds.value = [selected.value.id];
      let activeHtmlUpdated = false;
      for (const tab of tabs.value) {
        if (!isFileTab(tab)) continue;
        const fresh = rows.find(item => item.id === tab.id);
        if (!fresh) continue;
        if (fresh.version === tab.version || tab.saving) continue;
        const isBin = binary(fresh);
        const isImg = image(fresh);
        const wasDeleted = Boolean(tab.deleted);
        const isNowDeleted = Boolean(fresh.deleted);
        // 外部删除时不再尝试请求当前版本正文
        const text = (isBin || isImg || isNowDeleted) ? '' : await textOf(fresh);
        if (stopped || epoch !== refreshEpoch || targetSpace !== space.value) return false;
        if (tab.saving) continue;

        if (dirty(tab)) {
          // 本地有未保存修改：如果外部最新内容与本地完全一致，则自动解除冲突并对齐基线
          if (!isNowDeleted && !isImg && !isBin && text === tab.text) {
            Object.assign(tab, fresh, { base: text, text, binary: isBin, deleted: 0, conflict: null });
          } else {
            tab.conflict = { ...fresh, text, deleted: isNowDeleted };
          }
        } else {
          // 本地无未保存修改：自动重新加载最新内容（保持当前模式与光标）
          const fileName = fresh.path.split('/').pop();
          Object.assign(tab, fresh, { base: text, text, binary: isBin, deleted: isNowDeleted ? 1 : 0, conflict: null });
          if (!wasDeleted && isNowDeleted) {
            showToast(`文件已被外部删除：${fileName}`);
          } else if (wasDeleted && !isNowDeleted) {
            showToast(`文件已重新出现并加载：${fileName}`);
          } else if (tab === active.value) {
            if (ext(tab) === 'html') activeHtmlUpdated = true;
            showToast(`已自动重新加载：${fileName}`);
          }
        }
        if (tab === active.value) await getHistory();
        schedulePersist();
      }
      // HTML 运行预览状态下，自身或同空间任意依赖（CSS/JS/图片等）变化时自动重新打包刷新 iframe
      if (
        (activeHtmlUpdated || treeChanged) &&
        mode.value === 'run' &&
        active.value &&
        isFileTab(active.value) &&
        ext(active.value) === 'html' &&
        !active.value.deleted &&
        !dirty(active.value)
      ) {
        await runPage(true);
      }
    } while (refreshQueued && !stopped && epoch === refreshEpoch && targetSpace === space.value);
    return ok;
  }

  function refresh() {
    if (!space.value || stopped) return Promise.resolve(false);
    // 合并并发刷新请求，避免首屏加载时 wsConnected 等事件取消首次 refresh 导致 tree 为空
    if (refreshPromise) {
      refreshQueued = true;
      return refreshPromise;
    }
    const epoch = ++refreshEpoch;
    const targetSpace = space.value;
    const pending = runRefresh(epoch, targetSpace).finally(() => {
      if (refreshPromise === pending) refreshPromise = null;
    });
    refreshPromise = pending;
    return pending;
  }

  async function save(tab) {
    if (!tab || !dirty(tab) || tab.saving || readonly.value) return;
    if (tab.conflict || tab.deleted) throw new Error('请先处理文件冲突');
    tab.saving = true;
    const content = tab.text;
    try {
      const saved = await api(`/api/files/${tab.id}/content`, { method: 'PUT', body: { expectedVersion: tab.version, content } });
      Object.assign(tab, saved, { base: content, preview: false });
      if (tab === active.value) await getHistory();
      schedulePersist();
    } finally {
      tab.saving = false;
      await refresh();
    }
  }

  async function closeTab(tab) {
    if (!tab || tab.pinned) return;
    if (dirty(tab)) {
      const choice = await showUnsavedDialog(tab.path);
      if (choice === 'cancel') return;
      if (choice === 'save') {
        await save(tab);
        if (dirty(tab)) return;
      }
    }
    const idx = tabs.value.indexOf(tab);
    tabs.value = tabs.value.filter(item => item !== tab);
    if (active.value === tab) {
      const next = tabs.value[idx] || tabs.value[idx - 1] || null;
      focus(next);
    }
    schedulePersist();
  }

  async function closeTabs(list) {
    const targets = [...(list || [])];
    for (const tab of targets) {
      if (!tabs.value.includes(tab) || tab.pinned) continue;
      if (dirty(tab)) {
        const choice = await showUnsavedDialog(tab.path);
        if (choice === 'cancel') return;
        if (choice === 'save') {
          await save(tab);
          if (dirty(tab)) return;
        }
      }
      tabs.value = tabs.value.filter(item => item !== tab);
    }
    if (active.value && !tabs.value.includes(active.value)) {
      focus(tabs.value.at(-1) || null);
    }
    schedulePersist();
  }

  async function revealInExplorer(node = null) {
    if (!space.value) return;
    await api(`/api/workspaces/${encodeURIComponent(space.value)}/reveal`, {
      method: 'POST',
      body: node?.id ? { id: node.id } : {},
    });
  }

  function revealInTree(node) {
    if (!node) return;
    const target = tree.value.find(item => item.id === node.id) || node;
    layout.left = true;
    layout.view = 'files';
    trash.value = false;
    search.value = '';
    reveal(target.path);
    selected.value = target;
    schedulePersist();
  }

  async function leave() {
    persist();
    if (project.value) await switchProject(null);
    else closeLibrary();
  }

  async function choose(id) {
    persist();
    const target = state.projects.find(item => item.id === id);
    if (target) return switchProject(target);
    restored = false;
    restoring = true;
    refreshEpoch++;
    refreshPromise = null;
    refreshQueued = false;
    treeLoadedFor = '';
    lastTreeSig = '';
    tabs.value = [];
    tree.value = [];
    clearSelection();
    undoStack.value = [];
    redoStack.value = [];
    focus(null);
    expanded.clear();
    search.value = '';
    space.value = id;
    watchSpace(id);
    try {
      const loaded = await refresh();
      if (loaded && !stopped) await restoreState();
    } finally {
      if (!restored) restoring = false;
    }
  }

  function reveal(name) {
    const parts = String(name || '').split('/');
    for (let depth = 1; depth < parts.length; depth++) expanded.add(parts.slice(0, depth).join('/'));
  }

  async function create(kind, name, content = '') {
    const result = await api(url.value, { method: 'POST', body: { kind, path: name, content } });
    trash.value = false;
    reveal(result.path);
    await refresh();
    if (kind === 'file') {
      await open(result, undefined, undefined, { preview: false });
    } else {
      expanded.add(result.path);
      selected.value = tree.value.find(n => n.id === result.id) || result;
    }
    schedulePersist();
    return result;
  }

  /**
   * 直接上传任意类型文件（不限制扩展名，支持指定相对路径以保留文件夹层级，重名自动数字递增）
   */
  async function uploadFile(file, targetRelativePath = '') {
    const form = new FormData();
    form.append('file', file);
    const desiredPath = targetRelativePath || (prefix.value + file.name);
    form.append('path', desiredPath);
    const data = await api(`/api/workspaces/${encodeURIComponent(space.value)}/upload`, {
      method: 'POST',
      body: form,
      isFormData: true,
    });
    trash.value = false;
    reveal(data.path);
    return data;
  }

  /**
   * 批量上传文件与空文件夹（外部拖拽/多选上传/剪贴板粘贴共用）
   */
  async function uploadBatch({ files = [], dirs = [] }, baseDir = '') {
    const base = baseDir ? baseDir.replace(/\/+$/, '') + '/' : '';
    let count = 0;
    for (const dir of dirs) {
      try {
        await api(url.value, { method: 'POST', body: { kind: 'dir', path: base + dir } });
        reveal(base + dir);
        expanded.add(base + dir);
        count++;
      } catch (err) {
        if (!/已存在/.test(err.message)) throw err;
      }
    }
    for (const item of files) {
      const f = item.file || item;
      const rel = item.relativePath || f.name;
      await uploadFile(f, base + rel);
      count++;
    }
    await refresh();
    schedulePersist();
    if (count > 0) showToast(`已导入 ${count} 项`);
  }

  /**
   * 复制文件或非空文件夹到目标目录（重名自动递增重命名）
   */
  async function copyNodeTo(sourceId, targetDir = '') {
    const result = await api(`/api/workspaces/${encodeURIComponent(space.value)}/copy`, {
      method: 'POST',
      body: { id: sourceId, targetDir },
    });
    trash.value = false;
    if (targetDir) expanded.add(targetDir);
    reveal(result.path);
    await refresh();
    selected.value = tree.value.find(n => n.id === result.id) || result;
    schedulePersist();
    return result;
  }

  async function modify(node, operation, targetPath, options = {}) {
    const prevPath = node.path;
    const body = { expectedVersion: node.version, path: targetPath, recursive: Boolean(options.recursive) };
    await api(`${url.value}/${node.id}${operation === 'restore' ? '/restore' : ''}`, {
      method: { restore: 'POST', trash: 'DELETE', move: 'PATCH' }[operation],
      body,
    });
    if (operation === 'move') {
      syncMovedPaths(prevPath, targetPath);
      if (options.recordUndo !== false && targetPath !== prevPath) {
        pushUndo({
          kind: options.undoKind || 'move',
          items: [{ id: node.id, fromPath: prevPath, toPath: targetPath }],
        });
      }
    } else if (operation === 'trash') {
      // 关闭已被移入回收站的标签
      const trashedTabs = tabs.value.filter(tab => isFileTab(tab) && (tab.id === node.id || tab.path.startsWith(node.path + '/')));
      if (trashedTabs.length) {
        tabs.value = tabs.value.filter(tab => !trashedTabs.includes(tab));
        if (trashedTabs.includes(active.value)) focus(tabs.value.at(-1) || null);
      }
    }
    if (!options.skipRefresh) {
      await refresh();
      schedulePersist();
    }
  }

  /**
   * 批量移动文件/文件夹到目标目录（自动过滤被选中的子项，并记录为单次撤销步骤）
   */
  async function moveNodes(nodes, targetDir = '', options = {}) {
    if (readonly.value) return [];
    const list = filterTopLevelNodes(
      (Array.isArray(nodes) ? nodes : [nodes]).filter(item => item && !item.deleted),
    );
    const moved = [];
    const errors = [];
    for (const source of list) {
      const latest = tree.value.find(item => item.id === source.id && !item.deleted);
      if (!latest) continue;
      const baseName = latest.path.split('/').pop();
      const dest = targetDir ? `${targetDir}/${baseName}` : baseName;
      if (dest === latest.path) continue;
      if (latest.kind === 'dir' && dest.startsWith(latest.path + '/')) {
        errors.push(`不能将「${latest.path}」移入自身子目录`);
        continue;
      }
      try {
        await modify(latest, 'move', dest, { recordUndo: false, skipRefresh: true });
        moved.push({ id: latest.id, fromPath: latest.path, toPath: dest });
      } catch (err) {
        errors.push(`${latest.path}：${err?.message || '移动失败'}`);
      }
    }
    if (moved.length) {
      if (options.recordUndo !== false) {
        pushUndo({ kind: options.undoKind || 'move', items: moved });
      }
      if (targetDir) expanded.add(targetDir);
      await refresh();
      selectedIds.value = moved.map(item => item.id);
      selected.value = tree.value.find(item => item.id === moved[0].id) || null;
      schedulePersist();
      showToast(moved.length === 1 ? '已移动' : `已移动 ${moved.length} 项`);
    }
    if (errors.length) showToast(errors[0]);
    return moved;
  }

  async function applyHistoryEntry(entry, direction) {
    if (!entry?.items?.length || readonly.value) return false;
    const isUndo = direction === 'undo';
    const items = isUndo ? [...entry.items].reverse() : [...entry.items];
    const done = [];
    const errors = [];
    for (const item of items) {
      const latest = tree.value.find(n => n.id === item.id && !n.deleted);
      if (!latest) {
        errors.push(`目标已不存在或已删除：${isUndo ? item.toPath : item.fromPath}`);
        continue;
      }
      const nextPath = isUndo ? item.fromPath : item.toPath;
      if (latest.path === nextPath) {
        done.push(item);
        continue;
      }
      try {
        await modify(latest, 'move', nextPath, { recordUndo: false, skipRefresh: true });
        done.push(item);
      } catch (err) {
        errors.push(`${latest.path}：${err?.message || '操作失败'}`);
      }
    }
    if (done.length) {
      await refresh();
      selectedIds.value = done.map(item => item.id);
      selected.value = tree.value.find(item => item.id === done[0].id) || null;
      schedulePersist();
      const label = entry.kind === 'rename' ? '重命名' : '移动';
      showToast(isUndo ? `已撤销${label}` : `已重做${label}`);
    }
    if (errors.length) showToast(errors[0]);
    return done.length > 0;
  }

  async function undoTreeOp() {
    if (!undoStack.value.length || readonly.value) return;
    const entry = undoStack.value.pop();
    const ok = await applyHistoryEntry(entry, 'undo');
    if (ok) redoStack.value.push(entry);
    else undoStack.value.push(entry);
  }

  async function redoTreeOp() {
    if (!redoStack.value.length || readonly.value) return;
    const entry = redoStack.value.pop();
    const ok = await applyHistoryEntry(entry, 'redo');
    if (ok) undoStack.value.push(entry);
    else redoStack.value.push(entry);
  }

  async function trashWithConfirm(target) {
    if (!target || readonly.value) return;
    const list = filterTopLevelNodes(
      (Array.isArray(target) ? target : [target]).filter(item => item && !item.deleted),
    );
    if (!list.length) return;
    let msg;
    if (list.length === 1) {
      const node = list[0];
      const hasChildren = node.kind === 'dir' && tree.value.some(item => !item.deleted && item.path.startsWith(node.path + '/'));
      msg = hasChildren
        ? `确定将非空文件夹「${node.path}」及其全部子内容移入回收站吗？`
        : `确定将「${node.path}」移入回收站吗？`;
    } else {
      msg = `确定将选中的 ${list.length} 项移入回收站吗？`;
    }
    const ok = await showConfirm(msg, {
      title: '移入回收站',
      confirmText: '删除',
      cancelText: '取消',
      defaultIndex: 0,
      danger: true,
    });
    if (!ok) return;
    const errors = [];
    for (const node of list) {
      const latest = tree.value.find(item => item.id === node.id && !item.deleted);
      if (!latest) continue;
      try {
        await modify(latest, 'trash', undefined, { recursive: true, skipRefresh: true });
      } catch (err) {
        errors.push(`${latest.path}：${err?.message || '删除失败'}`);
      }
    }
    clearSelection();
    await refresh();
    schedulePersist();
    if (errors.length) showToast(errors[0]);
    else showToast(list.length === 1 ? '已移入回收站' : `已将 ${list.length} 项移入回收站`);
  }

  async function pasteInto(targetDir = '') {
    const clip = clipboard.value;
    const rawNodes = clip?.nodes || (clip?.node ? [clip.node] : []);
    if (!rawNodes.length || readonly.value) return;
    const liveNodes = filterTopLevelNodes(
      rawNodes.map(item => tree.value.find(n => n.id === item.id && !n.deleted)).filter(Boolean),
    );
    if (!liveNodes.length) {
      clipboard.value = null;
      return showToast('剪贴板中的项目已不存在');
    }
    if (clip.mode === 'copy') {
      for (const node of liveNodes) {
        await copyNodeTo(node.id, targetDir);
      }
      showToast(liveNodes.length === 1 ? '已粘贴' : `已粘贴 ${liveNodes.length} 项`);
    } else if (clip.mode === 'cut') {
      await moveNodes(liveNodes, targetDir, { undoKind: 'move' });
      clipboard.value = null;
    }
  }

  async function compare(entry, other) {
    const tab = active.value;
    const before = { ...entry, id: tab.id };
    const after = { ...(other || tab), id: tab.id };
    const [original, modified] = await Promise.all([textOf(before), textOf(after)]);
    if (tab !== active.value) return;
    diff.value = { before, after, original, modified, baseline: tab.version };
    display('diff');
    layout.view = 'edit';
  }

  async function revert() {
    const tab = active.value;
    if (dirty(tab) || tab.conflict) throw new Error('请先保存或放弃本地修改');
    const ok = await showConfirm(`在 ${tab.path} 创建一个还原版本？`, {
      title: '还原版本',
      confirmText: '还原',
      cancelText: '取消',
      defaultIndex: 0,
    });
    if (!ok) return;
    await api(`/api/files/${tab.id}/revert`, { method: 'POST', body: { sourceVersion: diff.value.before.version, expectedVersion: diff.value.baseline } });
    display('edit');
    await refresh();
  }

  async function resolveConflict(action = 'merge') {
    const tab = active.value;
    if (!tab?.conflict) return;
    const fresh = tab.conflict;
    if (action === 'discard' || action === true) {
      // 放弃本地未保存更改，直接加载外部最新版本
      const ok = await showConfirm(`确定放弃「${tab.path}」的本地修改并加载外部最新版本吗？`, {
        title: '加载外部版本',
        confirmText: '加载外部版本',
        cancelText: '取消',
        defaultIndex: 1,
        danger: true,
      });
      if (!ok) return;
      Object.assign(tab, fresh, { text: fresh.text, base: fresh.text, conflict: null, deleted: fresh.deleted ? 1 : 0 });
      display('edit');
      schedulePersist();
      showToast('已加载外部最新版本');
      return;
    }
    if (action === 'overwrite') {
      // 用本地修改强制覆盖外部最新版本
      if (fresh.deleted) {
        const localText = tab.text;
        tabs.value = tabs.value.filter(item => item !== tab);
        await create('file', tab.path, localText);
        showToast('已重新保存到磁盘');
        return;
      }
      const localText = tab.text;
      Object.assign(tab, fresh, { text: localText, base: fresh.text, conflict: null, deleted: 0 });
      await save(tab);
      display('edit');
      showToast('已覆盖保存为本地版本');
      return;
    }
    // merge / false：保留本地编辑内容，以最新外部版本作为新的保存基线
    Object.assign(tab, fresh, { text: tab.text, base: fresh.text, conflict: null, deleted: fresh.deleted ? 1 : 0 });
    display('edit');
    schedulePersist();
    showToast('已更新基线，请继续编辑并保存');
  }

  function attach(tab) {
    if (state.draftAttachments.length >= 6) return showToast('每次最多 6 个附件');
    if (dirty(tab)) return showToast('请先保存文件');
    if (tab.selection && mode.value === 'edit') state.draftText += `\n${tab.path}\n${tab.selection}`;
    else state.draftAttachments.push({ id: tab.id, version: tab.version, name: tab.path, isImage: image(tab), sizeBytes: tab.size });
    if (!project.value) leave().catch(warn);
    else {
      layout.right = true;
      layout.view = 'ai';
    }
  }

  async function runPage(silent = false) {
    const tab = active.value;
    if (!tab) return;
    if (dirty(tab)) {
      if (silent) return;
      throw new Error('请先保存再运行');
    }
    const seq = ++runPageSeq;
    clearPreviewLogs();
    runtimeError.value = '';
    if (!silent) {
      page.value = '';
      mode.value = 'edit';
    }
    const html = await bundlePage(tab, tree.value);
    if (seq !== runPageSeq || active.value !== tab || stopped || !html) return;
    if (silent && mode.value !== 'run') return;
    // 确保相同 srcdoc 也能重新挂载 iframe 时才切换，避免无变化闪烁
    if (silent && page.value === html) return;
    page.value = html;
    mode.value = 'run';
    tab.viewMode = 'run';
    schedulePersist();
  }

  async function requestFile() {
    const request = state.fileRequest;
    layout.left = true;
    if (request?.search) {
      layout.view = 'files';
      return;
    }
    if (!request?.fileId && !request?.path && !request?.proposal) {
      layout.view = 'files';
      return;
    }
    const node = tree.value.find(item => request.fileId ? item.id === request.fileId : !item.deleted && item.path === request.path);
    if (request.proposal) {
      const preview = await api(`/api/workspaces/${space.value}/preview/${request.proposal}`);
      if (node) await open(node, undefined, undefined, { preview: false });
      diff.value = preview;
      display('diff');
      layout.view = 'edit';
      return;
    }
    await open(node, request.version, request.line, { preview: false });
  }

  async function restoreState() {
    // 仅在当前空间的目录树确实加载完成后才执行恢复，防止空树覆盖已持久化标签
    if (treeLoadedFor !== space.value) return;
    const saved = readStored(space.value);
    if (!saved) {
      restoring = false;
      restored = true;
      return;
    }
    restoring = true;
    try {
      if (Array.isArray(saved.expanded)) {
        saved.expanded.forEach(name => expanded.add(name));
      }
      if (Array.isArray(saved.tabs)) {
        for (const item of saved.tabs) {
          const savedId = typeof item === 'string' ? item : item?.id;
          const node = tree.value.find(n => n.id === savedId && !n.deleted);
          if (!node) continue;
          try {
            const isBin = binary(node);
            const isImg = image(node);
            const savedTabMode = typeof item === 'object' && ['edit', 'preview', 'run'].includes(item?.viewMode)
              ? item.viewMode
              : defaultViewMode(node);
            if (typeof item === 'object' && item?.dirty && !isBin && !isImg) {
              const freshText = await textOf(node);
              const tab = reactive({
                ...node,
                text: item.text ?? freshText,
                base: item.base ?? freshText,
                binary: isBin,
                preview: false,
                pinned: Boolean(item?.pinned),
                viewMode: savedTabMode === 'run' ? 'edit' : savedTabMode,
                line: item.line || 1,
                selection: '',
                position: item.position || { lineNumber: 1, column: 1 },
                conflict: item.version && item.version !== node.version ? { ...node, text: freshText } : null,
              });
              tabs.value.push(tab);
            } else {
              const text = (isBin || isImg) ? '' : await textOf(node);
              const tab = reactive({
                ...node,
                text,
                base: text,
                binary: isBin,
                preview: Boolean(item?.pinned) ? false : Boolean(item?.preview),
                pinned: Boolean(item?.pinned),
                viewMode: savedTabMode,
                line: item?.line || 1,
                selection: '',
                position: item?.position || { lineNumber: 1, column: 1 },
              });
              tabs.value.push(tab);
            }
          } catch {
            // 单个文件读取失败不中断其余标签与视图恢复
          }
        }
      }
      const targetTab = tabs.value.find(tab => tab.id === saved.active) || tabs.value.at(-1) || null;
      if (saved.layout) {
        Object.assign(layout, saved.layout);
        // 移动端进入项目时默认显示聊天，除非用户已明确处于其它有效视图
        if (project.value && isMobile && !['ai', 'files', 'mcp', 'edit'].includes(layout.view)) {
          layout.view = 'ai';
        }
        if (!project.value && (layout.view === 'ai' || layout.view === 'mcp')) {
          layout.view = 'files';
        }
        if (!project.value && layout.sideTab === 'mcp') {
          layout.sideTab = 'files';
        }
      } else if (project.value && isMobile) {
        layout.view = 'ai';
      }
      const desiredMode = targetTab?.viewMode || saved.mode;
      restoring = false;
      restored = true;
      focus(targetTab, desiredMode, false);
    } finally {
      restoring = false;
      restored = true;
    }
  }

  function flushPersist() {
    clearTimeout(persistTimer);
    persist();
  }

  function receive(event) {
    if (event.source !== frame.value?.contentWindow) return;
    const data = event.data;
    if (data?.previewLog && typeof data.previewLog.text === 'string') {
      const level = ['error', 'warn', 'info', 'log'].includes(data.previewLog.level) ? data.previewLog.level : 'log';
      const entry = {
        id: ++previewLogSeq,
        level,
        text: data.previewLog.text.slice(0, 4000),
        time: Number(data.previewLog.time) || Date.now(),
      };
      previewLogs.value.push(entry);
      if (previewLogs.value.length > 500) previewLogs.value.splice(0, previewLogs.value.length - 500);
      if (level === 'error') runtimeError.value = entry.text.slice(0, 500);
      return;
    }
    if (typeof data?.previewError === 'string') {
      const text = data.previewError.slice(0, 500);
      runtimeError.value = text;
      previewLogs.value.push({ id: ++previewLogSeq, level: 'error', text, time: Date.now() });
    }
  }

  watch(() => state.fileRequest, () => requestFile().catch(warn));
  watch(() => state.spaceEvent, event => {
    if (event?.space !== space.value) return;
    if (event.action === 'removed') {
      localStorage.removeItem(STORAGE_PREFIX + space.value);
      state.projects = state.projects.filter(item => item.id !== space.value);
      tabs.value = [];
      tree.value = [];
      focus(null);
      state.projectDialog = null;
      if (project.value) switchProject(null).catch(warn);
      else closeLibrary();
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => refresh().catch(warn), 100);
  });
  watch(() => state.mcpLogEvent, event => {
    if (!project.value || event?.projectId !== project.value.id) return;
    if (event.cleared) {
      mcpLogs.value = [];
      mcpUnread.value = 0;
      return;
    }
    if (event.log) {
      mcpLogs.value = [event.log, ...mcpLogs.value.filter(item => item.id !== event.log.id)].slice(0, 200);
      if (!layout.left || layout.sideTab !== 'mcp') {
        mcpUnread.value = Math.min(99, mcpUnread.value + 1);
      }
    }
  });
  watch(() => state.openProjectSettingsId, id => {
    if (id && project.value?.id === id) {
      state.openProjectSettingsId = '';
      openSettingsTab();
    }
  });
  watch(() => state.wsConnected, online => { if (online && restored) refresh().catch(warn); });
  // 监听标签内容、斜体预览态与视图模式变化（确保持续编辑与切换模式都能实时持久化）
  watch(() => tabs.value.filter(isFileTab).map(tab => [tab.id, tab.preview, tab.pinned, tab.viewMode, tab.text]), () => {
    for (const tab of tabs.value) {
      if (!isFileTab(tab)) continue;
      if (tab.preview && dirty(tab)) tab.preview = false;
      // 若用户手动修改使本地内容与外部版本完全一致，自动清除冲突提示
      if (tab.conflict && !tab.conflict.deleted && !image(tab) && !binary(tab) && tab.text === tab.conflict.text) {
        Object.assign(tab, tab.conflict, { base: tab.text, conflict: null });
      }
    }
    state.dirtyPaths = tabs.value.filter(dirty).map(tab => tab.path);
    schedulePersist();
  });
  watch(() => [...expanded], schedulePersist);
  watch(() => [layout.left, layout.right, layout.sideTab, layout.view, layout.explorer, layout.assistant, layout.timelineOpen, layout.timelineHeight, layout.consoleOpen, layout.consoleHeight], schedulePersist);
  watch(() => state.activeChatId, id => {
    if (project.value) localStorage.setItem(`litechat_chat:${space.value}`, id);
  });

  function onWindowFocus() {
    if (document.visibilityState === 'visible' && space.value && restored) {
      refresh().catch(warn);
    }
  }

  onMounted(async () => {
    window.addEventListener('beforeunload', flushPersist);
    window.addEventListener('pagehide', flushPersist);
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('visibilitychange', onWindowFocus);
    window.addEventListener('message', receive);
    try {
      if (!project.value) spaces.value = (await api('/api/workspaces')).spaces;
      if (!space.value || stopped) return;
      watchSpace(space.value);
      const loaded = await refresh();
      if (loaded && !stopped) await restoreState();
      if (state.fileRequest) await requestFile();
      if (project.value) {
        loadMcpStatus();
        loadMcpLogs();
        if (state.openProjectSettingsId === project.value.id) {
          state.openProjectSettingsId = '';
          openSettingsTab();
        }
      }
    } catch (error) {
      warn(error);
    }
  });

  onBeforeUnmount(() => {
    stopped = true;
    clearTimeout(timer);
    flushPersist();
    watchSpace('');
    state.dirtyPaths = [];
    window.removeEventListener('beforeunload', flushPersist);
    window.removeEventListener('pagehide', flushPersist);
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('visibilitychange', onWindowFocus);
    window.removeEventListener('message', receive);
  });

  return {
    project, spaces, space, current, readonly, tree, tabs, active, selected, selectedIds, selectedNodes, undoStack, redoStack, expanded, search, trash, timeline, diff, mode, page, frame, runtimeError, previewLogs, clearPreviewLogs, clipboard, layout, prefix, visible,
    mcpLogs, mcpUnread, mcpEnabled, mcpLoading,
    selectSingle, toggleSelect, selectRange, selectAllVisible, clearSelection,
    display, focus, promoteTab, pinTab, getHistory, open, refresh, save, closeTab, closeTabs, revealInExplorer, revealInTree, leave, choose, create, uploadFile, uploadBatch, copyNodeTo, modify, moveNodes, undoTreeOp, redoTreeOp, trashWithConfirm, pasteInto, compare, revert, resolveConflict, attach, runPage,
    openSettingsTab, openMcpLogTab, loadMcpStatus, loadMcpLogs, clearMcpLogs, toggleSideTab,
  };
}

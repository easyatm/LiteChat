import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { apiRequest as api } from './api.js';
import { closeLibrary, showToast, state, switchProject, watchSpace } from './store.js';
import { bundlePage, loadFile } from './preview.js';

export const dirty = tab => tab.text !== tab.base;
export const image = file => file?.mime?.startsWith('image/');
export const ext = file => file?.path.split('.').pop().toLowerCase();
export const language = tab => ({ js:'javascript', md:'markdown', svg:'xml', html:'html', css:'css', json:'json' }[ext(tab)] || 'plaintext');
export const warn = error => showToast(error.message || '操作失败');
export const labels = { create:'创建', save:'保存', upload:'上传', template:'模板导入', move:'移动', trash:'移入回收站', restore:'恢复', revert:'还原', tool:'工具产出', output:'助手生成' };
const textOf = async file => image(file) ? '' : (await loadFile(file)).text();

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
  const expanded = reactive(new Set());
  const search = ref('');
  const trash = ref(false);
  const timeline = ref([]);
  const diff = ref(null);
  const mode = ref('edit');
  const page = ref('');
  const frame = ref(null);
  const runtimeError = ref('');
  const layout = reactive({ left:true, right:true, view:'files', explorer:245, assistant:380 });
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
  let refreshId = 0;
  let timer;
  let stopped = false;
  function display(next) { page.value=''; runtimeError.value=''; mode.value=next; }
  function focus(tab) {
    active.value = tab;
    selected.value = tree.value.find(item => item.id === tab?.id) || null;
    const previewExts = project.value ? ['svg', 'csv', 'json'] : ['md', 'svg', 'csv', 'json'];
    display(previewExts.includes(ext(tab)) ? 'preview' : 'edit');
    if (tab) layout.view = 'edit';
    getHistory().catch(warn);
  }
  async function getHistory(more = false) {
    const tab = active.value;
    if (!more) timeline.value = [];
    if (!tab) return;
    const cursor = more ? timeline.value.at(-1)?.seq : '';
    const result = await api(`/api/files/${tab.id}/history?cursor=${cursor}`);
    if (tab === active.value) timeline.value = more ? [...timeline.value,...result.entries] : result.entries;
  }
  async function open(node, version, line) {
    if (!node) throw new Error('文件不存在');
    if (node.kind === 'dir') {
      selected.value = node;
      if (expanded.has(node.path)) expanded.delete(node.path); else expanded.add(node.path);
      return;
    }
    if (node.space !== space.value) return;
    let tab = tabs.value.find(item => item.id === node.id);
    if (!tab) {
      const text = await textOf(node);
      if (node.space !== space.value || stopped) return;
      tab = tabs.value.find(item => item.id === node.id);
      if (!tab) {
        tabs.value.push({ ...node, text, base:text, selection:'', position:{ lineNumber:1, column:1 } });
        tab = tabs.value.at(-1);
      }
    }
    tab.line = line;
    focus(tab);
    if (version && version !== tab.version) await compare({ version, path:node.path, mime:node.mime });
  }
  async function refresh() {
    const request = ++refreshId;
    if (!space.value) return;
    const rows = [];
    let cursor = 0;
    do {
      const result = await api(`${url.value}?cursor=${cursor}`);
      if (request !== refreshId || stopped) return;
      rows.push(...result.nodes);
      cursor = result.cursor;
    } while (cursor);
    tree.value = rows;
    selected.value = rows.find(item => item.id === selected.value?.id) || null;
    for (const tab of tabs.value) {
      const fresh = rows.find(item => item.id === tab.id);
      if (!fresh || fresh.version === tab.version || tab.saving) continue;
      const text = await textOf(fresh);
      if (request !== refreshId || stopped || tab.saving) return;
      if (dirty(tab)) tab.conflict = { ...fresh, text };
      else Object.assign(tab, fresh, { base:text, text, conflict:null });
      if (tab === active.value) await getHistory();
    }
  }
  async function save(tab) {
    if (!tab || !dirty(tab) || tab.saving || readonly.value) return;
    if (tab.conflict || tab.deleted) throw new Error('请先处理文件冲突');
    tab.saving = true;
    const content = tab.text;
    try {
      const saved = await api(`/api/files/${tab.id}/content`, { method:'PUT', body:{ expectedVersion:tab.version, content } });
      Object.assign(tab, saved, { base:content });
      if (tab === active.value) await getHistory();
    } finally { tab.saving = false; await refresh(); }
  }
  async function canLeave(list = tabs.value) {
    for (const tab of list.filter(dirty)) {
      if (confirm(`保存 ${tab.path} 的修改？`)) await save(tab);
      else if (!confirm(`放弃 ${tab.path} 尚未保存的内容？`)) return false;
      else continue;
      if (dirty(tab)) return false;
    }
    return true;
  }
  async function closeTab(tab) {
    if (!await canLeave([tab])) return;
    tabs.value = tabs.value.filter(item => item !== tab);
    if (active.value === tab) focus(tabs.value.at(-1));
  }
  function persist() {
    if (project.value) sessionStorage.setItem(`layout:${space.value}`, JSON.stringify({ expanded:[...expanded], tabs:tabs.value.map(tab=>tab.id), active:active.value?.id, layout }));
  }
  async function leave() {
    if (!await canLeave()) return;
    persist();
    if (project.value) await switchProject(null); else closeLibrary();
  }
  async function choose(id) {
    if (!await canLeave()) return;
    const target = state.projects.find(item => item.id === id);
    if (target) return switchProject(target);
    tabs.value = []; tree.value = []; focus(null); expanded.clear(); search.value = '';
    space.value = id; watchSpace(id); await refresh();
  }
  function reveal(name) {
    const parts = name.split('/');
    for (let depth = 1; depth < parts.length; depth++) expanded.add(parts.slice(0, depth).join('/'));
  }
  async function create(kind, name, content = '', file) {
    const body = { kind, path:name, content };
    if (file) {
      const data = new FormData(); data.append('file', file);
      body.draftId = (await api('/api/files/drafts',{ method:'POST',body:data,isFormData:true })).draft.id;
    }
    const result = await api(url.value, { method:'POST',body });
    trash.value = false;
    reveal(result.path);
    await refresh();
    if (kind === 'file') await open(result);
    else { expanded.add(result.path); selected.value = result; }
  }
  async function modify(node, operation, path) {
    const body = { expectedVersion:node.version, path };
    await api(`${url.value}/${node.id}${operation==='restore'?'/restore':''}`, { method:{ restore:'POST', trash:'DELETE', move:'PATCH' }[operation], body });
    if (operation === 'move') {
      reveal(path);
      const renamed = name => name === node.path || name.startsWith(node.path + '/') ? path + name.slice(node.path.length) : name;
      for (const name of [...expanded]) {
        if (renamed(name) !== name) { expanded.delete(name); expanded.add(renamed(name)); }
      }
      if (space.value === (state.project?.id || state.activeChatId)) state.directory = renamed(state.directory);
    }
    await refresh();
  }
  async function compare(entry, other) {
    const tab = active.value;
    const before = { ...entry,id:tab.id };
    const after = { ...(other || tab),id:tab.id };
    const [original, modified] = await Promise.all([textOf(before),textOf(after)]);
    if (tab !== active.value) return;
    diff.value = { before, after, original, modified, baseline:tab.version };
    display('diff'); layout.view = 'edit';
  }
  async function revert() {
    const tab = active.value;
    if (dirty(tab) || tab.conflict) throw new Error('请先保存或放弃本地修改');
    if (!confirm(`在 ${tab.path} 创建一个还原版本？`)) return;
    await api(`/api/files/${tab.id}/revert`, { method:'POST', body:{ sourceVersion:diff.value.before.version, expectedVersion:diff.value.baseline } });
    display('edit'); await refresh();
  }
  function resolveConflict(discard) {
    const tab = active.value;
    const fresh = tab.conflict;
    const text = discard ? fresh.text : tab.text;
    Object.assign(tab, fresh, { text, base:fresh.text, conflict:null });
    display('edit');
  }
  function attach(tab) {
    if (state.draftAttachments.length >= 6) return showToast('每次最多 6 个附件');
    if (dirty(tab)) return showToast('请先保存文件');
    if (tab.selection && mode.value === 'edit') state.draftText += `\n${tab.path}\n${tab.selection}`;
    else state.draftAttachments.push({ id:tab.id, version:tab.version, name:tab.path, isImage:image(tab), sizeBytes:tab.size });
    if (!project.value) leave().catch(warn); else { layout.right=true; layout.view='ai'; }
  }
  async function runPage() {
    const tab = active.value;
    if (dirty(tab)) throw new Error('请先保存再运行');
    display('edit');
    const html = await bundlePage(tab, tree.value);
    if (html && active.value === tab && !stopped) { page.value = html; mode.value = 'run'; }
  }
  async function requestFile() {
    const request = state.fileRequest;
    layout.left = true;
    if (request?.search) { layout.view = 'files'; return; }
    if (!request?.fileId && !request?.path && !request?.proposal) { layout.view='files'; return; }
    const node = tree.value.find(item => request.fileId ? item.id === request.fileId : !item.deleted && item.path === request.path);
    if (request.proposal) {
      const preview = await api(`/api/workspaces/${space.value}/preview/${request.proposal}`);
      if (node) await open(node);
      diff.value = preview;
      display('diff'); layout.view='edit'; return;
    }
    await open(node, request.version, request.line);
  }
  function beforeUnload(event) {
    persist();
    if (tabs.value.some(dirty)) { event.preventDefault(); event.returnValue=''; }
  }
  function receive(event) {
    if (event.source === frame.value?.contentWindow && typeof event.data?.previewError === 'string') runtimeError.value = event.data.previewError.slice(0,500);
  }
  watch(() => state.fileRequest, () => requestFile().catch(warn));
  watch(() => state.spaceEvent, event => {
    if (event?.space !== space.value) return;
    if (event.action === 'removed') {
      state.projects=state.projects.filter(item=>item.id!==space.value);
      tabs.value=[]; tree.value=[]; focus(null);
      state.projectDialog=null;
      if (project.value) switchProject(null).catch(warn); else closeLibrary();
      return;
    }
    clearTimeout(timer); timer = setTimeout(() => refresh().catch(warn), 100);
    if (page.value) showToast('文件已变化，请重新运行');
  });
  watch(() => state.wsConnected, online => { if (online) refresh().catch(warn); });
  watch(() => tabs.value.filter(dirty).map(tab=>tab.path), paths => { state.dirtyPaths=paths; });
  watch(() => state.activeChatId, id => { if (project.value) sessionStorage.setItem(`chat:${space.value}`,id); });
  onMounted(async () => {
    window.addEventListener('beforeunload',beforeUnload);
    window.addEventListener('message',receive);
    try {
      if (!project.value) spaces.value = (await api('/api/workspaces')).spaces;
      if (!space.value || stopped) return;
      watchSpace(space.value); await refresh();
      const saved = JSON.parse(sessionStorage.getItem(`layout:${space.value}`) || 'null');
      if (saved) {
        saved.expanded.forEach(name=>expanded.add(name));
        for (const id of saved.tabs) {
          const node = tree.value.find(item=>item.id===id && !item.deleted);
          if (node) await open(node);
        }
        focus(tabs.value.find(item=>item.id===saved.active) || tabs.value.at(-1));
        Object.assign(layout,saved.layout);
      }
      if (state.fileRequest) await requestFile();
    } catch (error) { warn(error); }
  });
  onBeforeUnmount(() => {
    stopped = true; clearTimeout(timer); watchSpace(''); state.dirtyPaths=[];
    window.removeEventListener('beforeunload',beforeUnload); window.removeEventListener('message',receive);
  });
  return { project,spaces,space,current,readonly,tree,tabs,active,selected,expanded,search,trash,timeline,diff,mode,page,frame,runtimeError,layout,prefix,visible,
    display,focus,getHistory,open,save,closeTab,leave,choose,create,modify,compare,revert,resolveConflict,attach,runPage };
}
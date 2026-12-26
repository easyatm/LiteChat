<script setup>
import { computed, nextTick, ref, watch } from 'vue';
import { apiRequest } from '../lib/api.js';
import { openConversation, startNewChat, state } from '../lib/store.js';
import { fileUrl, svgImage } from '../lib/preview.js';
import { parseMarkdownBlocks, tryParseSimpleCsv } from '../lib/markdown.js';
import { formatFileSize } from '../lib/format.js';
import { useWorkbench, dirty, image, ext, language, labels, warn } from '../lib/workbench.js';
import Icon from './Icon.vue';
import CodeEditor from './CodeEditor.vue';
import PathInput from './PathInput.vue';
import './workspace.css';

const { project,spaces,space,current,readonly,tree,tabs,active,selected,expanded,search,trash,timeline,diff,mode,page,frame,runtimeError,layout,prefix,visible,
  display,focus,getHistory,open,save,closeTab,leave,choose,create,modify,compare,revert,resolveConflict,attach,runPage } = useWorkbench();
const picker = ref(null);
const editing = ref(null);
const searchBox = ref(null);
const searching = ref(false);
const rows = computed(() => {
  const edit = editing.value;
  if (!edit || edit.node) return visible.value;
  const items = [...visible.value];
  const index = edit.parent ? items.findIndex(item => item.path === edit.parent) : -1;
  const depth = edit.parent ? edit.parent.split('/').length : 0;
  items.splice(index + 1, 0, { id: 'draft', path: edit.initial, kind: edit.kind, depth });
  return items;
});
function begin(kind, node = null, content = '') {
  layout.left = true;
  layout.view = 'files';
  trash.value = false;
  if (!node) {
    search.value = '';
    if (prefix.value) expanded.add(selected.value.path);
  }
  editing.value = { kind, node, content, parent: prefix.value.slice(0,-1), initial: node ? node.path : '' };
}
async function commitPath(name) {
  const { node, kind, content, parent } = editing.value;
  if (node) await modify(node, 'move', name);
  else await create(kind, parent ? `${parent}/${name}` : name, content);
}
function toggleSearch(show) {
  searching.value = show;
  if (!show) search.value = '';
  else nextTick(() => searchBox.value?.select());
}
watch(() => state.fileRequest, request => { if (request?.search) toggleSearch(true); });
watch([space, trash], () => { editing.value = null; toggleSearch(false); });
const hits = ref([]);
const nextHit = ref(null);
watch([search,space,trash], () => { hits.value = []; nextHit.value = null; });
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
  if (ext(active.value) === 'md') return { blocks: parseMarkdownBlocks(text) };
  if (ext(active.value) === 'csv') return { rows: tryParseSimpleCsv(text) };
  if (ext(active.value) === 'svg') return { url: svgImage(text) };
  try { return { text: JSON.stringify(JSON.parse(text), null, 2) }; } catch { return { text }; }
});
async function removeChat() {
  if (!confirm('删除当前聊天及消息？项目文件和时间线将保留。')) return;
  const id = state.activeChatId;
  await apiRequest(`/api/chats/${id}`, { method:'DELETE' });
  state.chats = state.chats.filter(chat => chat.id !== id);
  startNewChat(); delete state.draftsMap[id];
}
function resize(event, side) {
  const handle = event.currentTarget;
  handle.setPointerCapture(event.pointerId);
  handle.onpointermove = move => {
    if (side === 'left') layout.explorer = Math.max(190,Math.min(innerWidth*0.32,move.clientX));
    else layout.assistant = Math.max(300,Math.min(innerWidth*0.48,innerWidth-move.clientX));
  };
  handle.onlostpointercapture = () => { handle.onpointermove = null; };
}
function upload(event) {
  const file = event.target.files[0];
  if (file) create('file',prefix.value + file.name,'',file).catch(warn);
  event.target.value = '';
}
async function locate(entry) {
  if (!project.value) await leave();
  await openConversation(entry.conversation);
  layout.view='ai'; layout.right=true;
  document.getElementById(entry.message)?.scrollIntoView();
}
function inspect(original) {
  diff.value = { original, modified:active.value.text };
  display('diff');
}
</script>

<template>
  <section class="ide" :data-view="layout.view">
    <div class="ide-bar">
      <button class="ico" title="返回 LiteChat" aria-label="返回 LiteChat" @click="leave().catch(warn)"><Icon name="back" /></button>
      <button class="ico wide-only" title="文件侧栏" @click="layout.left=!layout.left"><Icon name="panel" /></button>
      <strong class="ell">{{ project?.name || current?.name || '资料空间' }}</strong>
      <span class="ell muted grow wide-only">{{ active?.path }}</span>
      <div class="compact-tabs" v-if="space"><button v-for="(title,key) in (project?{files:'文件',edit:'编辑',ai:'AI'}:{files:'文件',edit:'编辑'})" :key="key" :class="{chosen:layout.view===key}" @click="layout.view=key;layout.left=layout.right=true">{{ title }}</button></div>
      <button v-if="project" class="ico" title="项目设置" @click="state.projectDialog=project"><Icon name="settings" /></button>
      <button v-if="project" class="ico wide-only" title="AI 面板" @click="layout.right=!layout.right"><Icon name="chat" /></button>
    </div>
    <div class="ide-body">
      <div v-if="layout.left" class="explorer" :style="{width:layout.explorer+'px'}">
        <div v-if="!project" class="ide-bar"><select class="input" :value="space" @change="choose($event.target.value).catch(warn); $event.target.value=space"><option value="">全部资料空间</option><option v-for="item in spaces" :key="item.id" :value="item.id">{{ item.name }}</option></select></div>
        <template v-if="space">
          <div class="ide-bar tree-tools">
            <button class="ico" title="搜索文件" aria-label="搜索文件" :aria-expanded="searching" :class="{chosen:searching}" @click="toggleSearch(!searching)"><Icon name="search" /></button>
            <span v-if="trash" class="grow">回收站</span>
            <template v-if="!readonly && !trash">
              <button class="ico" title="新建文件" @click="begin('file')"><Icon name="edit" /></button>
              <button class="ico" title="新建目录" @click="begin('dir')"><Icon name="folder" /></button>
              <button class="ico" title="上传文件" @click="picker.click()"><Icon name="up" /></button>
              <input hidden type="file" ref="picker" @change="upload" />
            </template>
            <button class="ico" :title="trash?'返回目录':'回收站'" @click="trash=!trash;selected=null"><Icon :name="trash?'back':'trash'" /></button>
          </div>
          <div v-if="searching" class="ide-bar" @keydown.esc.stop="toggleSearch(false)">
            <input id="fileSearch" ref="searchBox" v-model="search" class="input" type="search" placeholder="搜索文件或路径" @keydown.enter="!trash && searchText().catch(warn)" />
            <button v-if="!trash" class="ico" title="搜索正文" @click="searchText().catch(warn)"><Icon name="arrow" /></button>
            <button class="ico" title="关闭搜索" @click="toggleSearch(false)"><Icon name="close" /></button>
          </div>
          <div v-if="hits.length" class="search-hits">
            <button v-for="hit in hits" :key="hit.nodeId+':'+hit.line" class="ell" @click="open(tree.find(node=>node.id===hit.nodeId),hit.version,hit.line).then(()=>display('edit')).catch(warn)">{{ hit.path }} {{ hit.line ? `:${hit.line} ${hit.excerpt}` : '' }}</button>
            <button v-if="nextHit" @click="searchText(nextHit).catch(warn)">更多结果</button>
          </div>
          <div class="tree-scroll" @click.self="selected=null">
            <div v-for="node in rows" :key="node.id" class="tree-row" :class="{chosen:selected?.id===node.id}" :style="!search.trim() && !trash && (node.depth || 0) > 4 ? { minWidth: `${(node.depth || 0) * 14 + 160}px` } : undefined">
              <PathInput v-if="editing && editing.kind!=='trash' && (editing.node?.id || 'draft')===node.id" :key="editing.kind+':'+(editing.node?.id||editing.parent)" :initial="editing.initial" :kind="editing.kind" :style="!editing.node && (node.depth || 0) > 0 ? { paddingLeft: `${(node.depth || 0) * 14}px` } : undefined" :submit="commitPath" @done="editing=null" @cancel="editing=null" />
              <template v-else-if="editing?.kind==='trash' && editing.node.id===node.id">
                <span class="ell grow">移入回收站：{{ node.path }}</span>
                <button class="ico" title="确认移入回收站" @click="modify(node,'trash').then(()=>editing=null).catch(warn)"><Icon name="check" /></button>
                <button class="ico" title="取消" @click="editing=null"><Icon name="close" /></button>
              </template>
              <template v-else>
              <button class="tree-name" :title="node.path" :style="{paddingLeft:`${search.trim()||trash?6:6+(node.depth ?? node.path.split('/').length-1)*14}px`}" @click="open(node).catch(warn)">
                <Icon :name="node.kind==='dir'?(expanded.has(node.path)?'chev':'right'):image(node)?'image':ext(node)==='md'?'book':'code'" :size="16" />
                <span class="ell">{{ search.trim()||trash?node.path:node.path.split('/').pop() }}</span>
              </button>
              <template v-if="!readonly">
                <button v-if="trash" class="ico" title="恢复" @click="modify(node,'restore').catch(warn)"><Icon name="retry" /></button>
                <template v-else><button class="ico" title="移动或重命名" @click="begin(node.kind,node)"><Icon name="pen" /></button><button class="ico" title="移入回收站" @click="begin('trash',node)"><Icon name="trash" /></button></template>
              </template>
              </template>
            </div>
            <p class="empty" v-if="!rows.length">{{ search?'未找到文件':trash?'回收站为空':'空目录' }}</p>
          </div>
          <button v-if="prefix && !readonly" class="ell" @click="state.directory=state.directory===selected.path?'':selected.path">{{ state.directory===selected.path?'取消上传目录':'聊天上传到 '+prefix }}</button>
          <div v-if="active" class="timeline">
            <div class="ide-bar"><Icon name="clock" :size="15" /><b>时间线</b><span class="ell muted">{{ active.path }}</span></div>
            <div v-for="(entry,index) in timeline" :key="entry.version" class="tree-row">
              <button class="tree-name" :title="entry.path" @click="compare(entry,entry.version===active.version?timeline[index+1]:null).catch(warn)"><span class="ell">{{ labels[entry.action] }} · {{ entry.actor }}<br/><small>{{ new Date(entry.created).toLocaleString() }}</small></span></button>
              <button v-if="entry.conversation" title="定位原消息" class="ico" @click="locate(entry).catch(warn)"><Icon name="chat" /></button>
            </div>
            <button v-if="timeline.length && timeline.length%50===0" @click="getHistory(true).catch(warn)">更早记录</button>
          </div>
        </template>
        <div v-else class="tree-scroll"><button v-for="item in spaces" :key="item.id" class="tree-name" @click="choose(item.id).catch(warn)"><Icon :name="item.project?'folder':'chat'" /><span class="ell">{{ item.name }}</span></button><p v-if="!spaces.length" class="empty">暂无资料空间</p></div>
        <div class="ide-grip" @pointerdown="resize($event,'left')"></div>
      </div>
      <div class="editor-area">
        <div class="file-tabs" v-if="tabs.length"><div v-for="tab in tabs" :key="tab.id" :class="{chosen:active===tab}"><button class="ell" :title="tab.path" @click="focus(tab)">{{ dirty(tab)?'● ':'' }}{{ tab.path.split('/').pop() }}</button><button class="ico" title="关闭文件" @click="closeTab(tab).catch(warn)"><Icon name="close" :size="14" /></button></div></div>
        <div v-if="active" class="ide-bar tools-bar">
          <button class="ico" title="时间线" @click="layout.left=true;layout.view='files'"><Icon name="clock" /></button>
          <button v-if="!image(active)" class="ico" title="编辑源码" @click="display('edit')"><Icon name="code" /></button>
          <button v-if="['svg','md','csv','json'].includes(ext(active))" class="ico" title="预览" @click="display('preview')"><Icon name="eye" /></button>
          <button v-if="ext(active)==='html' && !readonly && !active.deleted" class="btn" @click="runPage().catch(warn)"><Icon name="zap" :size="15" />{{ page?'重载':'运行' }}</button>
          <button v-if="page" class="ico" title="停止" @click="display('edit')"><Icon name="stop" /></button>
          <span class="grow"></span>
          <button v-if="!readonly && !active.deleted && (project || space===state.activeChatId)" class="ico" :title="active.selection?'引用选区':'附加到聊天'" @click="attach(active)"><Icon name="attach" /></button>
          <a class="ico" :href="fileUrl(active)+'&download=1'" title="下载"><Icon name="download" /></a>
          <button v-if="!readonly && !active.deleted && !image(active)" class="btn" :disabled="!dirty(active)||active.saving||!!active.conflict" @click="save(active).catch(warn)"><Icon name="check" :size="15" />保存</button>
        </div>
        <div v-if="active?.conflict" class="ide-bar wrap notice warn">外部已修改
          <button @click="inspect(active.conflict.text)">最新与本地</button>
          <button @click="inspect(active.base)">基线与本地</button>
          <button v-if="!active.conflict.deleted" @click="resolveConflict(false)">以最新为基线手工合并</button>
          <button @click="resolveConflict(true)">放弃本地</button><button @click="begin('file',null,active.text)">另存为</button>
        </div>
        <div class="editor-pane">
          <template v-for="tab in tabs" :key="tab.id">
            <CodeEditor v-if="!image(tab)" v-show="tab===active && mode==='edit'" v-model="tab.text" :language="language(tab)" :line="tab.line" :readonly="readonly || !!tab.deleted" @position="tab.position=$event" @selection="tab.selection=$event" @save="save(tab).catch(warn)" />
          </template>
          <div v-if="mode==='diff' && diff" class="comparison">
            <div class="ide-bar wrap">
              <button class="ico" title="关闭对比" @click="display('edit')"><Icon name="back" /></button>
              <template v-if="diff.before">
                <select :value="diff.before.version" @change="compare(timeline.find(entry=>entry.version===$event.target.value),diff.after).catch(warn)"><option v-for="entry in timeline" :key="entry.version" :value="entry.version">{{ entry.path }} · {{ entry.seq }}</option></select>
                <span>与</span><select :value="diff.after.version" @change="compare(diff.before,timeline.find(entry=>entry.version===$event.target.value)).catch(warn)"><option v-for="entry in timeline" :key="entry.version" :value="entry.version">{{ entry.seq }} · {{ labels[entry.action] }}</option></select>
                <button v-if="!readonly&&!active.deleted" class="btn" @click="revert().catch(warn)">还原左侧版本</button>
              </template>
              <b v-else>变更对比</b>
            </div>
            <div v-if="diff.before && image(diff.before)" class="image-diff"><img :src="fileUrl(diff.before)" /><img :src="fileUrl(diff.after)" /></div>
            <CodeEditor v-else :model-value="diff.modified" :compare="diff.original" :language="language(active)" readonly />
          </div>
          <template v-else-if="active">
            <img v-if="image(active)" class="workspace-image" :src="fileUrl(active)" :alt="active.path" />
            <div v-else-if="mode==='preview'" class="ide-preview">
              <template v-if="rendered.blocks"><template v-for="(block,index) in rendered.blocks" :key="index"><pre v-if="block.code!=null">{{ block.code }}</pre><div v-else v-html="block.html"></div></template></template>
              <table v-else-if="rendered.rows"><tr v-for="(row,index) in rendered.rows" :key="index"><td v-for="(cell,col) in row" :key="col">{{ cell }}</td></tr></table>
              <img v-else-if="rendered.url" class="workspace-image" :src="rendered.url" />
              <pre v-else>{{ rendered.text || active.text }}</pre>
            </div>
            <template v-else-if="mode==='run'"><p class="error" v-if="runtimeError">{{ runtimeError }}</p><iframe ref="frame" sandbox="allow-scripts allow-forms allow-popups allow-downloads allow-modals allow-presentation allow-pointer-lock" referrerpolicy="no-referrer" :srcdoc="page" title="运行预览"></iframe></template>
          </template>
          <div v-else class="ide-empty"><Icon name="code" :size="42" /><strong>{{ project?.name || current?.name || '资料空间' }}</strong><button v-if="space && !readonly" class="btn" @click="begin('file')"><Icon name="plus" />新建文件</button></div>
        </div>
        <div v-if="active" class="ide-status"><span class="ell grow">{{ active.deleted?'回收站':active.conflict?'冲突':dirty(active)?'未保存':'已保存' }} · {{ formatFileSize(active.size) }}</span><span v-if="!image(active)">行 {{ active.position.lineNumber }} 列 {{ active.position.column }} · {{ language(active) }} · UTF-8 · {{ active.text.includes('\r\n')?'CRLF':'LF' }}</span></div>
      </div>
      <div v-if="project" v-show="layout.right" class="ide-ai" :style="{width:layout.assistant+'px'}">
        <div class="ide-grip" @pointerdown="resize($event,'right')"></div>
        <div class="ide-bar"><select class="input grow" aria-label="项目聊天" :value="state.activeChatId" @change="openConversation($event.target.value)"><option value="" disabled>新聊天</option><option v-for="chat in state.chats" :key="chat.id" :value="chat.id">{{ chat.title }}</option></select>
          <button class="ico" title="新建项目聊天" @click="startNewChat"><Icon name="plus" /></button><button v-if="state.activeChatId" class="ico" title="删除聊天" @click="removeChat().catch(warn)"><Icon name="trash" /></button>
        </div>
        <slot />
      </div>
    </div>
  </section>
</template>
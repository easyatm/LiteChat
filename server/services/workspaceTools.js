import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { config } from '../config.js';
import { inspectImageBuffer } from './imageHelper.js';
import { atPath, fail, isEditableMime, mutate, mutateNode, nodes, one, permissions, snapshot, spaceDirName, validPath } from './workspace.js';

const string = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const page = { cursor: { type: 'integer', minimum: 0 } };
const range = { startLine: positive, endLine: positive };
const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const edits = { type: 'array', minItems: 1, maxItems: 50, items: schema({ ...range, oldText: string, newText: string }, ['oldText', 'newText']) };
const definitions = [
  ['info', '获取当前项目（工作区）的基本信息与描述介绍，包括名称、权限级别及项目说明。建议在首次开始任务或需要了解项目背景、目录约定与注意事项时优先调用。', {}],
  ['list', '列一层目录，根路径为空串，路径均相对当前资料空间', page],
  ['search', '递归搜索当前资料空间的文件正文，忽略大小写，按文件返回路径、行号和匹配行。正则可用 | 同时搜索多个关键词。', {
    query: { ...string, minLength: 1, maxLength: 1024, description: '搜索文本或正则表达式。' },
    isRegexp: { type: 'boolean', description: '是否使用正则表达式，默认 false。' },
    includePattern: { ...string, minLength: 1, maxLength: 768, description: '相对资料空间根目录的 Glob，如 src/**、**/*.js 或 src/main.js。省略时搜索全部文本文件。' },
    maxResults: { ...positive, maximum: 200, description: '最多返回的匹配行数，默认 50，最多 200。' },
  }, ['query']],
  ['read', '读取当前文件，行范围从 1 开始且含首尾，默认 200 行，最多 500 行。行号及 | 不属于原文，编辑时不要包含。续读使用提示的 startLine。视觉模型可读取支持的图片，其他二进制只返回文件信息。', range],
  ['mkdir', '在已有目录中新建空目录', {}],
  ['write', '新建文本文件，不覆盖已有文件，修改请用 workspace_edit', { content: string }, ['content']],
  ['edit', '在当前正文中精确替换，oldText 须唯一，行范围可选且含首尾，所有项基于同一原文、不可重叠。仅空文件允许单项空 oldText 插入。匹配失败时重新读取。', { edits }, ['edits']],
  ['move', '同空间移动或改名，不覆盖目标', { targetPath: string }, ['targetPath']],
  ['delete', '移入回收站，仅限文件或空目录', {}],
].map(([suffix, description, props, required = []]) => {
  const name = `workspace_${suffix}`;
  const input = suffix === 'search' || suffix === 'info' ? schema(props, required) : schema({ path: string, ...props }, ['path', ...required]);
  return { tool_id: name, tool_name: name, functionName: name, service_id: 'workspace', service_name: '资料空间',
    description, input_schema_json: JSON.stringify(input), write: !['info', 'list', 'search', 'read'].includes(suffix) };
});

export { definitions as workspaceToolDefinitions };

export function workspaceTools(id) {
  const row = one(`SELECT a.workspace_permission AS permission,p.permission AS cap,c.project_id FROM conversations c
    JOIN agents a ON a.id=c.agent_id LEFT JOIN projects p ON p.id=c.project_id
    WHERE c.id=? AND c.source='web' AND c.read_only=0 AND c.deleted_at IS NULL`, id);
  if (!row) return [];
  const level = Math.min(permissions.indexOf(row.permission), row.project_id ? permissions.indexOf(row.cap) : 2);
  return definitions.filter(tool => level === 2 || (level === 1 && !tool.write));
}

export function workspaceToolsForPermission(permission) {
  const level = permissions.indexOf(permission);
  if (level <= 0) return [];
  return definitions.filter(tool => level === 2 || (level === 1 && !tool.write));
}

export function editText(text, changes) {
  if (!text && changes.length === 1 && changes[0].oldText === '' && changes[0].startLine == null && changes[0].endLine == null) {
    return changes[0].newText;
  }
  const original = text.replace(/\r\n/g, '\n');
  const starts = [0];
  const carriage = [0];
  for (const match of text.matchAll(/\r?\n/g)) {
    carriage.push(carriage.at(-1) + match[0].length - 1);
    starts.push(match.index + match[0].length - carriage.at(-1));
  }
  function lineAt(offset) {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle;
    }
    return low;
  }
  const replacements = changes.map(({ oldText, newText, startLine, endLine }, index) => {
    if (!oldText || (startLine == null) !== (endLine == null) || startLine < 1 || startLine > endLine || endLine > starts.length) {
      fail('invalid_range', '无效的原文或行范围', { index, totalLines: starts.length });
    }
    const target = oldText.replace(/\r\n/g, '\n');
    const from = starts[(startLine || 1) - 1];
    const until = starts[endLine] ?? original.length;
    const candidates = [];
    let count = 0;
    let first;
    for (let pos = original.indexOf(target, from); pos >= 0 && pos + target.length <= until; pos = original.indexOf(target, pos + 1)) {
      if (!count) first = pos;
      if (count++ < 8) candidates.push(lineAt(pos) + 1);
    }
    if (count !== 1) fail(count ? 'ambiguous_match' : 'text_not_found', '原文须唯一匹配', { index, count, candidates });
    const last = first + target.length;
    return { index, start: first + carriage[lineAt(first)], end: last + carriage[lineAt(last)], value: newText.replace(/\r?\n/g, text.includes('\r\n') ? '\r\n' : '\n') };
  }).sort((left, right) => right.start - left.start);
  let previous;
  for (const change of replacements) {
    if (previous && previous.start < change.end) fail('overlapping_edits', '编辑范围重叠', { indices: [previous.index, change.index] });
    text = text.slice(0, change.start) + change.value + text.slice(change.end);
    previous = change;
  }
  return text;
}

function read(node, args, supportsVision) {
  if (node.kind !== 'file') fail('invalid_format', '请选择文件');
  const { entry, filePath } = snapshot(node);
  const header = `File: ${node.path}`;
  if (!isEditableMime(entry.mime)) {
    const info = `${header}\nType: ${entry.mime}\nSize: ${entry.size} bytes`;
    if (!entry.mime.startsWith('image/')) return { text: `${info}\n[Binary file. Content reading is not supported.]` };
    if (!supportsVision) return { text: `${info}\n[Image omitted. This model does not support vision.]` };
    const bytes = fs.readFileSync(filePath);
    const image = inspectImageBuffer(bytes);
    if (!image.ok || image.mime !== entry.mime) return { text: `${info}\n[Unsupported or invalid image.]` };
    return { text: info, imageUrl: `data:${image.mime};base64,${bytes.toString('base64')}` };
  }
  const text = fs.readFileSync(filePath, 'utf8');
  if (!text) return { text: `${header}\n[Empty file]` };
  const rows = text.split(/\r?\n/);
  const { startLine = 1, endLine = startLine + 199 } = args;
  if (startLine < 1 || startLine > rows.length || endLine < startLine) fail('invalid_range', '行号超出范围', { totalLines: rows.length });
  const lastLine = Math.min(rows.length, endLine, startLine + 499);
  const lines = [];
  let size = 0;
  for (let line = startLine; line <= lastLine; line++) {
    const value = `${line}|${rows[line - 1]}`;
    size += Buffer.byteLength(value) + 1;
    if (size > 65536) {
      if (!lines.length) fail('line_too_long', '单行过长', { line });
      break;
    }
    lines.push(value);
  }
  const last = startLine + lines.length - 1;
  const next = last < rows.length ? `\n\n[More content available. Next startLine: ${last + 1}]` : '';
  return { text: `${header}\nLines: ${startLine}-${last} of ${rows.length}\n\n${lines.join('\n')}${next}` };
}

export function browse(space, name, args, extraInfo) {
  const matches = [];
  const skip = args.cursor || 0;
  let seen = 0;
  function add(hit) { if (seen++ >= skip) matches.push(hit); }
  for (const node of nodes(space)) {
    if (node.deleted || (args.path && !node.path.startsWith(args.path + '/'))) continue;
    const info = { path: node.path, kind: node.kind, size: node.size, ...extraInfo?.(node) };
    if (name === 'workspace_list') {
      if (path.posix.dirname(node.path) === (args.path || '.')) add(info);
    } else {
      if (path.posix.basename(node.path).includes(args.query)) add({ ...info, match: 'name' });
      if (node.kind === 'file' && isEditableMime(node.mime)) {
        const rows = fs.readFileSync(snapshot(node).filePath, 'utf8').split(/\r?\n/);
        for (let index = 0; index < rows.length && matches.length <= 40; index++) {
          const offset = rows[index].indexOf(args.query);
          if (offset >= 0) add({ ...info, match: 'content', line: index + 1, excerpt: rows[index].slice(Math.max(0, offset - 50), offset + 150) });
        }
      }
    }
    if (matches.length > 40) break;
  }
  return { items: matches.slice(0, 40), cursor: matches.length > 40 ? skip + 40 : null };
}

async function search(space, args, signal) {
  // 旧版待确认调用不能因忽略原有目录限制而扩大搜索范围。
  if ('path' in args || 'cursor' in args) return { isError: true, text: '搜索参数已变更，请使用 includePattern 限定范围并重新调用。' };
  signal?.throwIfAborted();
  // 只把当前空间已登记的活跃文本文件交给线程，Glob 不参与磁盘寻址。
  const files = nodes(space).filter(node => !node.deleted && node.kind === 'file' && isEditableMime(node.mime))
    .map(node => node.path);
  const worker = new Worker(new URL('./workspaceSearch.js', import.meta.url), {
    workerData: { root: config.workspacesDir, directory: spaceDirName(space), files, args },
  });
  const timeout = AbortSignal.timeout(10000);
  try {
    const [result] = await once(worker, 'message', { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return result;
  } catch {
    signal?.throwIfAborted();
    return { isError: true, text: timeout.aborted ? '搜索超时，请缩小范围或简化正则表达式。' : '搜索失败，请检查搜索条件。' };
  } finally {
    await worker.terminate();
  }
}

function getSpaceInfo(space) {
  const proj = one('SELECT id, name, permission, description, created_at FROM projects WHERE id=?', space);
  if (proj) {
    return {
      kind: 'project',
      id: proj.id,
      name: proj.name,
      permission: proj.permission,
      description: proj.description || '',
      createdAt: proj.created_at,
    };
  }
  const conv = one('SELECT id, title, created_at FROM conversations WHERE id=? AND deleted_at IS NULL', space);
  if (!conv) fail('not_found', '空间不存在');
  return {
    kind: 'conversation',
    id: conv.id,
    name: conv.title || '独立对话空间',
    permission: 'write',
    description: '',
    createdAt: conv.created_at,
  };
}

function performInSpace(space, name, args, meta = {}, supportsVision = false) {
  if (name === 'workspace_info') {
    return getSpaceInfo(space);
  }
  const target = validPath(args.path, name === 'workspace_list');
  const node = target && atPath(space, target);
  if (name === 'workspace_list') {
    if (target && node?.kind !== 'dir') fail('not_found', '目录不存在');
    return browse(space, name, args);
  }
  let result;
  if (name === 'workspace_mkdir' || name === 'workspace_write') {
    result = mutate(space, { action: name === 'workspace_mkdir' ? 'mkdir' : 'create', path: target, content: args.content }, meta);
  } else {
    if (!node) fail('not_found', '文件不存在');
    if (name === 'workspace_read') return read(node, args, supportsVision);
    const action = { workspace_edit: 'save', workspace_move: 'move', workspace_delete: 'trash' }[name];
    let content;
    if (action === 'save') {
      if (node.kind !== 'file' || !isEditableMime(node.mime)) fail('invalid_format', '仅支持文本');
      content = editText(fs.readFileSync(snapshot(node).filePath, 'utf8'), args.edits);
    }
    result = mutateNode(space, node, { action, path: args.targetPath, content }, meta);
  }
  return { path: result.path, action: result.unchanged ? 'unchanged' : result.action };
}

export function executeWorkspaceTool(chat, name, args, callId, message, supportsVision = false, signal) {
  try {
    if (!workspaceTools(chat.id).some(tool => tool.tool_name === name)) fail('permission_denied', '文件工具未授权');
    const space = chat.project_id || chat.id;
    if (name === 'workspace_search') return search(space, args, signal);
    const meta = { conversation: chat.id, message, callId, actor: chat.agent_name_snapshot };
    const result = performInSpace(space, name, args, meta, supportsVision);
    if (name === 'workspace_read') return { ...result, isError: false };
    if (name === 'workspace_info') return { text: JSON.stringify({ ok: true, ...result }), isError: false };
    return { text: JSON.stringify({ ok: true, path: args.path, ...result }), isError: false };
  } catch (error) {
    return { text: JSON.stringify({ ok: false, path: args.path, ...(error.issue || { code: 'io_error', message: '文件操作失败' }) }), isError: true };
  }
}

/**
 * 供项目 MCP Server 直接复用内置工作台工具（按项目权限校验，支持读取图片返回 base64）
 */
export async function executeSpaceWorkspaceTool(space, permission, name, args = {}, meta = {}, signal) {
  try {
    if (!workspaceToolsForPermission(permission).some(tool => tool.tool_name === name)) {
      fail('permission_denied', '项目权限不允许执行该工具');
    }
    if (name === 'workspace_search') return await search(space, args, signal);
    const result = performInSpace(space, name, args, { actor: meta.actor || 'MCP', ...meta }, true);
    if (name === 'workspace_read') return { ...result, isError: false };
    if (name === 'workspace_info') return { text: JSON.stringify({ ok: true, ...result }), isError: false };
    return { text: JSON.stringify({ ok: true, path: args.path, ...result }), isError: false };
  } catch (error) {
    return { text: JSON.stringify({ ok: false, path: args?.path, ...(error.issue || { code: 'io_error', message: '文件操作失败' }) }), isError: true };
  }
}
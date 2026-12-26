import fs from 'node:fs';
import path from 'node:path';
import { atPath, checkVersion, fail, history, isEditableMime, mutate, nodes, one, permissions, snapshot, validPath } from './workspace.js';

const string = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const page = { cursor: { type: 'integer', minimum: 0 } };
const range = { startLine: positive, endLine: positive };
const schema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const edits = { type: 'array', minItems: 1, maxItems: 50, items: schema({ ...range, oldText: { ...string, minLength: 1 }, newText: string }, ['oldText', 'newText']) };
const definitions = [
  ['list', '列一层目录，根路径为空串，路径均相对当前资料空间', page],
  ['search', '按文件名和正文搜索字面文本，返回行号；修改前先读取', { ...page, query: { ...string, minLength: 1, maxLength: 256 } }, ['query']],
  ['read', '读取已保存文本，行号从 1 开始，不属于原文。默认 200 行；续读传 version。', { version: string, startLine: positive, lineCount: { ...positive, maximum: 500 } }],
  ['history', '查询当前文件历史，返回可读取的版本', page],
  ['mkdir', '在已有目录中新建空目录', {}],
  ['write', '完整写入，创建时 expectedVersion 为 null，替换须先读当前版本；冲突时重读', { content: string, expectedVersion: { type: ['string', 'null'] } }, ['content', 'expectedVersion']],
  ['edit', '读取后按版本精确替换，oldText 须唯一，行范围可选且含首尾，所有项基于原文、不可重叠。冲突后重新读取，禁止强制覆盖。', { edits, expectedVersion: string }, ['edits', 'expectedVersion']],
  ['move', '同空间移动或改名，不覆盖目标', { targetPath: string, expectedVersion: string }, ['targetPath', 'expectedVersion']],
  ['delete', '移入回收站，仅限文件或空目录', { expectedVersion: string }, ['expectedVersion']],
].map(([suffix, description, props, required = []], index) => {
  const name = `workspace_${suffix}`;
  return { tool_id: name, tool_name: name, functionName: name, service_id: 'workspace', service_name: '资料空间',
    description, input_schema_json: JSON.stringify(schema({ path: string, ...props }, ['path', ...required])), write: index >= 4 };
});

export function workspaceTools(id) {
  const row = one(`SELECT a.workspace_permission AS permission,p.permission AS cap,c.project_id FROM conversations c
    JOIN agents a ON a.id=c.agent_id LEFT JOIN projects p ON p.id=c.project_id
    WHERE c.id=? AND c.source='web' AND c.read_only=0 AND c.deleted_at IS NULL`, id);
  if (!row) return [];
  const level = Math.min(permissions.indexOf(row.permission), row.project_id ? permissions.indexOf(row.cap) : 2);
  return definitions.filter(tool => level === 2 || (level === 1 && !tool.write));
}

export function editText(text, changes) {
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

function read(node, args) {
  const { entry, filePath } = snapshot(node, args.version);
  const info = { nodeId: node.id, version: entry.id, size: entry.size, mime: entry.mime };
  if (!isEditableMime(entry.mime)) return info;
  const text = fs.readFileSync(filePath, 'utf8');
  const rows = text.split(/\r?\n/);
  const { startLine = 1, lineCount = 200 } = args;
  if (startLine > rows.length) fail('invalid_range', '行号超出范围', { totalLines: rows.length });
  const lines = [];
  let size = 0;
  for (let line = startLine; line <= rows.length && lines.length < lineCount; line++) {
    const value = rows[line - 1];
    size += Buffer.byteLength(value);
    if (size > 65536) {
      if (!lines.length) fail('line_too_long', '单行过长', { line });
      break;
    }
    lines.push({ line, text: value });
  }
  const endLine = startLine + lines.length - 1;
  return { ...info, lines, startLine, endLine, eol: text.includes('\r\n') ? 'CRLF' : 'LF', totalLines: rows.length,
    truncated: endLine < rows.length, nextStartLine: endLine < rows.length ? endLine + 1 : null };
}

export function browse(space, name, args) {
  const matches = [];
  const skip = args.cursor || 0;
  let seen = 0;
  function add(hit) { if (seen++ >= skip) matches.push(hit); }
  for (const node of nodes(space)) {
    if (node.deleted || (args.path && !node.path.startsWith(args.path + '/'))) continue;
    const info = { path: node.path, nodeId: node.id, kind: node.kind, size: node.size, version: node.version };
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

function perform(chat, name, args, callId, message) {
  if (!workspaceTools(chat.id).some(tool => tool.tool_name === name)) fail('permission_denied', '文件工具未授权');
  const space = chat.project_id || chat.id;
  const browsing = ['workspace_list', 'workspace_search'].includes(name);
  const target = validPath(args.path, browsing);
  const node = target && atPath(space, target);
  if (browsing) {
    if (target && node?.kind !== 'dir') fail('not_found', '目录不存在');
    return browse(space, name, args);
  }
  const meta = { conversation: chat.id, message, callId, actor: chat.agent_name_snapshot };
  let result;
  if (name === 'workspace_mkdir' || (name === 'workspace_write' && args.expectedVersion === null)) {
    result = mutate(space, { action: name === 'workspace_mkdir' ? 'mkdir' : 'create', path: target, content: args.content }, meta);
  } else {
    if (!node) fail('not_found', '文件不存在');
    if (name === 'workspace_read') return read(node, args);
    if (name === 'workspace_history') {
      const items = history(node, args.cursor).map(({ version, seq, action, created, size }) => ({ version, seq, action, created, size }));
      return { items, cursor: items.length === 50 ? items.at(-1).seq : null };
    }
    checkVersion(node, args.expectedVersion);
    const action = { workspace_edit: 'save', workspace_write: 'save', workspace_move: 'move', workspace_delete: 'trash' }[name];
    let content = args.content;
    if (action === 'save') {
      if (node.kind !== 'file' || !isEditableMime(node.mime)) fail('invalid_format', '仅支持文本');
      const prior = one(`SELECT 1 FROM tool_calls WHERE conversation_id=? AND tool_name='workspace_read' AND state='completed'
        AND json_valid(result_text) AND json_extract(result_text,'$.version')=?`, chat.id, node.version);
      if (!prior) fail('read_required', '请先读取当前版本');
      if (args.edits) content = editText(fs.readFileSync(snapshot(node).filePath, 'utf8'), args.edits);
    }
    result = mutate(space, { id: node.id, action, path: args.targetPath, expectedVersion: args.expectedVersion, content }, meta);
  }
  return { nodeId: result.id, path: result.path, version: result.version, action: result.unchanged ? 'unchanged' : result.action };
}

export function executeWorkspaceTool(chat, name, args, callId, message) {
  try {
    const result = perform(chat, name, args, callId, message);
    return { text: JSON.stringify({ ok: true, path: args.path, ...result }), isError: false };
  } catch (error) {
    return { text: JSON.stringify({ ok: false, path: args.path, ...(error.issue || { code: 'io_error', message: '文件操作失败' }) }), isError: true };
  }
}
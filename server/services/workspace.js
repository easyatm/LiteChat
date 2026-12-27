import { randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb, runTransaction } from '../db.js';
import { inspectTextBuffer, inspectImageBuffer } from './imageHelper.js';
import { markInternalWrite } from './workspaceWatcher.js';

export const changes = new EventEmitter();
export const permissions = ['off', 'read', 'write'];
export const uid = prefix => `${prefix}_${randomUUID()}`;
export const one = (sql, ...params) => getDb().prepare(sql).get(...params);
export const all = (sql, ...params) => getDb().prepare(sql).all(...params);
export const run = (sql, ...params) => getDb().prepare(sql).run(...params);
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export function fail(code, message, extra = {}) {
  throw Object.assign(new Error(message), { issue: { code, message, ...extra } });
}

const PREFIXED_SPACE_RE = /^\d{4}-\d{2}-\d{2}\.\d{6}-(.+)$/;
const HISTORY_KEY_PREFIX = 'history:';
const LEGACY_BLOB_RE = /^blob_[\w-]+$/;
const TEXT_MIME_MAP = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'text/plain; charset=utf-8',
  '.html': 'text/plain; charset=utf-8',
  '.htm': 'text/plain; charset=utf-8',
  '.css': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8',
  '.cjs': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.vue': 'text/plain; charset=utf-8',
  '.svg': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8',
  '.cfg': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.bash': 'text/plain; charset=utf-8',
  '.zsh': 'text/plain; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.bat': 'text/plain; charset=utf-8',
  '.cmd': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.cc': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.php': 'text/plain; charset=utf-8',
  '.rb': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8',
  '.scss': 'text/plain; charset=utf-8',
  '.sass': 'text/plain; charset=utf-8',
  '.less': 'text/plain; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
};
const BINARY_MIME_MAP = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};
export const isBinaryMime = mime => mime === 'application/octet-stream' || /^(audio|video|font|application\/(pdf|zip|gzip|x-tar|x-7z|vnd\.rar))/.test(mime || '');
export const isEditableMime = mime => !!mime && !mime.startsWith('image/') && !isBinaryMime(mime);
export const MAX_WORKSPACE_FILE_BYTES = 50 * 1024 * 1024;

/**
 * 历史版本与回收站文件的内部存储根目录（与 workspaces 同级，保证 workspaces 内只有真实文件结构）
 */
export function historyDir() {
  return path.join(path.dirname(config.workspacesDir), 'workspace_history');
}

/**
 * 生成日期时间前缀，格式如 2026-12-26.165959-（本地时间）
 */
export function formatWorkspacePrefix(timestampMs) {
  const date = new Date(Number(timestampMs) || Date.now());
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-`;
}

/**
 * 查询空间（项目或独立会话）的创建时间，用于生成稳定的目录前缀
 */
export function spaceCreatedAt(space) {
  const projectRow = one('SELECT created_at FROM projects WHERE id=?', space);
  if (projectRow) return projectRow.created_at;
  const convRow = one('SELECT created_at FROM conversations WHERE id=?', space);
  if (convRow) return convRow.created_at;
  return null;
}

/**
 * 获取空间在 workspaces 下的实际目录名（含创建时间前缀）
 */
export function spaceDirName(space) {
  if (!/^[\w-]+$/.test(space)) fail('invalid_path', '非法存储标识');
  const createdAt = spaceCreatedAt(space);
  if (createdAt == null) fail('not_found', '空间不存在');
  return `${formatWorkspacePrefix(createdAt)}${space}`;
}

/**
 * 查找 workspaces 中与指定空间 ID 匹配的所有目录（兼容带前缀目录与旧版纯 ID 目录）
 */
export function findSpaceDirs(space) {
  if (!space || !/^[\w-]+$/.test(space) || !fs.existsSync(config.workspacesDir)) return [];
  const matches = [];
  for (const name of fs.readdirSync(config.workspacesDir)) {
    const match = name.match(PREFIXED_SPACE_RE);
    if (name === space || (match && match[1] === space)) {
      matches.push(path.join(config.workspacesDir, name));
    }
  }
  return matches;
}

/**
 * 回滚批量文件系统操作（按逆序执行，尽量恢复到事务前状态）
 */
export function rollbackBatch(batch) {
  for (let i = batch.length - 1; i >= 0; i--) {
    const op = batch[i];
    try {
      if (typeof op === 'string') {
        fs.rmSync(op, { force: true });
      } else if (op?.type === 'unlink') {
        fs.rmSync(op.path, { force: true });
      } else if (op?.type === 'restore') {
        fs.mkdirSync(path.dirname(op.path), { recursive: true });
        fs.copyFileSync(op.backupPath, op.path);
      } else if (op?.type === 'rename') {
        if (fs.existsSync(op.from)) {
          fs.mkdirSync(path.dirname(op.to), { recursive: true });
          fs.renameSync(op.from, op.to);
        }
      } else if (op?.type === 'rmdir') {
        try {
          fs.rmdirSync(op.path);
        } catch {
          // 非空目录不强制删除
        }
      } else if (op?.type === 'mkdir') {
        fs.mkdirSync(op.path, { recursive: true });
      }
    } catch {
      // 回滚单个文件系统操作失败不掩盖原始错误
    }
  }
}

export function spaceFor(id) {
  const chat = one('SELECT * FROM conversations WHERE id=? AND deleted_at IS NULL', id);
  if (!chat) fail('not_found', '聊天不存在');
  return chat.project_id || id;
}

export function validPath(value, root = false) {
  if (root && value === '') return value;
  if (typeof value !== 'string' || value.length > 768 || value.split('/').some(part =>
    !part || part.length > 120 || part.trim() !== part || /[\x00-\x1f<>:"\\|?*]|\.$/.test(part))) {
    fail('invalid_path', '路径必须为合法的相对路径');
  }
  return value;
}

export function assertSafeChildSegments(baseDir, segments) {
  let current = baseDir;
  for (const part of segments) {
    if (!part || part === '.' || part === '..') fail('invalid_path', '禁止越界路径');
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) fail('invalid_path', '禁止符号链接');
  }
  const rel = path.relative(path.resolve(baseDir), path.resolve(current));
  if (rel.startsWith('..') || path.isAbsolute(rel)) fail('invalid_path', '路径超出允许目录边界');
  return current;
}

/**
 * 解析空间内真实文件/目录路径，或解析 workspace_history 中的历史/回收站副本路径
 */
export function disk(space, key = '') {
  if (!/^[\w-]+$/.test(space)) fail('invalid_path', '非法存储标识');
  if (key && key.startsWith(HISTORY_KEY_PREFIX)) {
    const histId = key.slice(HISTORY_KEY_PREFIX.length);
    if (!/^[\w-]+$/.test(histId)) fail('invalid_path', '非法历史存储标识');
    return assertSafeChildSegments(historyDir(), [space, histId]);
  }
  const dirName = spaceDirName(space);
  if (!key) {
    return assertSafeChildSegments(config.workspacesDir, [dirName]);
  }
  const parts = key.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\x00-\x1f<>:"\\|?*]/.test(part))) {
    fail('invalid_path', '非法存储标识');
  }
  return assertSafeChildSegments(config.workspacesDir, [dirName, ...parts]);
}

function writeFileAtomic(targetPath, bytes) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${uid('tmp')}`;
  try {
    fs.writeFileSync(tmpPath, bytes);
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

/**
 * 将当前活跃文件复制到内部历史区，并更新引用该活跃存储键的所有版本记录
 */
function archiveActiveToHistory(space, node, batch) {
  if (!node.storage_key || node.storage_key.startsWith(HISTORY_KEY_PREFIX)) {
    return null;
  }
  const activePath = disk(space, node.storage_key);
  if (!fs.existsSync(activePath)) {
    fail('not_found', '文件内容不存在');
  }
  const histKey = `${HISTORY_KEY_PREFIX}${uid('hist')}`;
  const histPath = disk(space, histKey);
  fs.mkdirSync(path.dirname(histPath), { recursive: true });
  fs.copyFileSync(activePath, histPath);
  batch.push({ type: 'unlink', path: histPath });
  run('UPDATE workspace_versions SET storage_key=? WHERE node=? AND storage_key=?', histKey, node.id, node.storage_key);
  return { histKey, histPath };
}

/**
 * 若当前空间是独立会话，在实际写入文件/目录后标记 workspace_ready = 1
 */
function markStandaloneWorkspaceReady(space) {
  run('UPDATE conversations SET workspace_ready=1 WHERE id=? AND project_id IS NULL', space);
}

/**
 * 按目录层级顺序排序节点：同级文件夹在前、文件在后，支持任意 N 级嵌套
 */
function sortNodesHierarchically(rows) {
  const active = rows.filter(row => !row.deleted);
  const deleted = rows.filter(row => row.deleted);
  const byParent = new Map();
  for (const row of active) {
    const slash = row.path.lastIndexOf('/');
    const parent = slash >= 0 ? row.path.slice(0, slash) : '';
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(row);
  }
  const compare = (a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    const aName = a.path.slice(a.path.lastIndexOf('/') + 1);
    const bName = b.path.slice(b.path.lastIndexOf('/') + 1);
    return aName.localeCompare(bName, 'zh-CN', { numeric: true, sensitivity: 'base' });
  };
  const ordered = [];
  const visited = new Set();
  const visit = parent => {
    const children = byParent.get(parent);
    if (!children) return;
    children.sort(compare);
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      ordered.push(child);
      if (child.kind === 'dir') visit(child.path);
    }
  };
  visit('');
  for (const row of active) {
    if (!visited.has(row.id)) ordered.push(row);
  }
  deleted.sort(compare);
  return [...ordered, ...deleted];
}

const selectNode = `SELECT n.*,v.size,v.mime,v.action,v.actor,v.created,v.seq,v.storage_key,v.digest
  FROM workspace_nodes n JOIN workspace_versions v ON v.id=n.version`;
export const byId = id => one(`${selectNode} WHERE n.id=?`, id);
export const atPath = (space, name) => one(`${selectNode} WHERE n.space=? AND n.path=? AND n.deleted=0`, space, validPath(name));
export const nodes = space => sortNodesHierarchically(all(`${selectNode} WHERE n.space=?`, space));
export function publicNode(node) {
  const { storage_key, digest, ...info } = node;
  return info;
}

export function snapshot(node, version = node.version) {
  const entry = one('SELECT * FROM workspace_versions WHERE node=? AND id=?', node.id, version);
  if (!entry?.storage_key) fail('not_found', '文件版本不存在');
  const filePath = disk(node.space, entry.storage_key);
  if (!fs.existsSync(filePath)) fail('not_found', '文件内容不存在');
  return { entry, filePath };
}

export function history(node, cursor = 0) {
  return all(`SELECT v.id AS version,v.seq,v.path,v.action,v.actor,v.created,v.size,v.mime,v.source_version,
    c.id AS conversation, CASE WHEN c.id IS NOT NULL THEN v.message END AS message,v.call_id
    FROM workspace_versions v LEFT JOIN conversations c ON c.id=v.conversation AND c.deleted_at IS NULL
    WHERE v.node=? AND v.seq<? ORDER BY v.seq DESC LIMIT 50`, node.id, Number(cursor) || Number.MAX_SAFE_INTEGER);
}

export function checkVersion(node, expectedVersion) {
  if (!node) fail('not_found', '文件或目录不存在');
  if (node.version !== expectedVersion) fail('version_conflict', '版本已变化，请重新读取', { expectedVersion, currentVersion: node.version });
}

export function validateBytes(name, bytes) {
  if (!Buffer.isBuffer(bytes)) fail('invalid_format', '无效的文件内容');
  if (bytes.length > MAX_WORKSPACE_FILE_BYTES) fail('limit_exceeded', '单个文件不能超过 50 MB');
  const ext = path.posix.extname(name).toLowerCase();
  const isRasterImage = ['.jpg', '.jpeg', '.webp', '.gif', '.png'].includes(ext);
  // 空文件允许创建任意扩展名并作为可编辑文本打开
  if (bytes.length === 0) {
    return TEXT_MIME_MAP[ext] || 'text/plain; charset=utf-8';
  }
  if (isRasterImage) {
    const inspected = inspectImageBuffer(bytes);
    if (inspected.ok) return inspected.mime;
    return 'application/octet-stream';
  }
  if (BINARY_MIME_MAP[ext]) {
    return BINARY_MIME_MAP[ext];
  }
  if (TEXT_MIME_MAP[ext]) {
    if (bytes.includes(0x00)) return 'application/octet-stream';
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return TEXT_MIME_MAP[ext];
    } catch {
      return 'application/octet-stream';
    }
  }
  // 未知扩展名：若为合法且不含 NUL 的 UTF-8 文本则视为文本，否则按二进制存储
  if (bytes.length <= 2 * 1024 * 1024 && !bytes.includes(0x00)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return 'text/plain; charset=utf-8';
    } catch {
      return 'application/octet-stream';
    }
  }
  return 'application/octet-stream';
}

export function uniquePath(space, name) {
  validPath(name);
  const { dir, ext, name: base } = path.posix.parse(name);
  let candidate = name;
  // 若目标已存在，按 (2), (3), ... 数字递增自动重命名
  for (let index = 2; atPath(space, candidate); index++) {
    const suffix = ` (${index})${ext}`;
    const stem = base.replace(/\s+\(\d+\)$/, '');
    const maxLen = Math.max(1, 120 - suffix.length);
    candidate = path.posix.join(dir, stem.slice(0, maxLen) + suffix);
  }
  return candidate;
}

function checkTarget(space, target, self) {
  validPath(target);
  const parent = path.posix.dirname(target);
  if (parent !== '.' && atPath(space, parent)?.kind !== 'dir') fail('not_found', '上级目录不存在');
  const existing = atPath(space, target);
  if (existing && existing.id !== self) fail('already_exists', '目标已存在');
}

export function publish(space, item, meta = {}) {
  const version = uid('rev');
  run(`INSERT INTO workspace_nodes(id,space,path,kind,version,deleted) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET path=excluded.path,version=excluded.version,deleted=excluded.deleted`,
    item.id, space, item.path, item.kind, version, item.deleted || 0);
  const result = run(`INSERT INTO workspace_versions(id,node,path,storage_key,size,mime,action,actor,created,conversation,message,call_id,source_version,digest)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, version, item.id, item.path, item.storage_key ?? null, item.size || 0, item.mime || '',
    meta.action, meta.actor || '用户', meta.created || Date.now(), meta.conversation || null, meta.message || null, meta.callId || null, meta.source || null, item.digest || null);
  const seq = Number(result.lastInsertRowid);
  // 内部写入短暂抑制磁盘 fs.watch 回声，避免重复生成 external_save 版本
  if (!String(meta.action || '').startsWith('external_')) {
    markInternalWrite(space, item.path);
  }
  queueMicrotask(() => {
    if (changes.listenerCount('change') && one('SELECT id FROM workspace_versions WHERE id=?', version)) {
      changes.emit('change', { space, id: item.id, version, seq, action: meta.action, path: item.path });
    }
  });
  return byId(item.id);
}

export function mutateNode(space, node, input, meta) {
  try {
    return mutate(space, { ...input, id: node.id, expectedVersion: node.version }, meta);
  } catch (error) {
    if (error.issue?.code === 'version_conflict') fail('file_changed', '文件已变更，请重新读取');
    throw error;
  }
}

export function mutate(space, input, meta = {}, batch = null) {
  if (!batch) {
    const created = [];
    try { return runTransaction(() => mutate(space, input, meta, created)); }
    catch (error) { rollbackBatch(created); throw error; }
  }
  const { action, expectedVersion } = input;
  const creating = action === 'mkdir' || action === 'create';
  const current = creating ? null : byId(input.id);
  if (!creating) {
    if (current?.space !== space || Boolean(current.deleted) !== (action === 'restore')) fail('not_found', '节点不存在');
    checkVersion(current, expectedVersion);
  }
  const target = creating || action === 'move' ? validPath(input.path) : current.path;
  if (action !== 'trash') checkTarget(space, target, current?.id);
  if ((creating || (action === 'move' && target !== current.path)) && fs.existsSync(disk(space, target))) {
    fail('already_exists', '目标已存在');
  }
  const item = current ? { ...current } : { id: uid('node'), kind: action === 'mkdir' ? 'dir' : 'file' };
  item.path = target;
  if (action === 'create' || action === 'save') {
    if (item.kind !== 'file' || (action === 'save' && !isEditableMime(current?.mime))) fail('invalid_format', '不能编辑此文件');
    if (!input.bytes && typeof input.content !== 'string') fail('invalid_format', '需要文件内容');
    const bytes = input.bytes || Buffer.from(input.content);
    item.mime = validateBytes(target, bytes);
    item.digest = digest(bytes);
    if (current?.digest === item.digest) return { ...current, unchanged: true };
    const used = one(`SELECT COALESCE(SUM(size), 0) AS total FROM (SELECT DISTINCT storage_key,size FROM workspace_versions v
      JOIN workspace_nodes n ON n.id=v.node WHERE n.space=? AND storage_key IS NOT NULL)`, space).total;
    if (used + bytes.length > 512 * 1024 * 1024) fail('limit_exceeded', '空间已达 512 MB 上限');
    item.size = bytes.length;
    const filename = disk(space, target);
    if (action === 'save') {
      const archived = archiveActiveToHistory(space, current, batch);
      writeFileAtomic(filename, bytes);
      if (archived) batch.push({ type: 'restore', path: filename, backupPath: archived.histPath });
    } else {
      writeFileAtomic(filename, bytes);
      batch.push({ type: 'unlink', path: filename });
      markStandaloneWorkspaceReady(space);
    }
    item.storage_key = target;
  } else if (action === 'revert') {
    const { entry, filePath } = snapshot(current, input.sourceVersion);
    if (entry.digest === current.digest) return { ...current, unchanged: true };
    const bytes = fs.readFileSync(filePath);
    item.mime = validateBytes(target, bytes);
    item.digest = entry.digest;
    item.size = entry.size;
    const filename = disk(space, target);
    const archived = archiveActiveToHistory(space, current, batch);
    writeFileAtomic(filename, bytes);
    if (archived) batch.push({ type: 'restore', path: filename, backupPath: archived.histPath });
    item.storage_key = target;
  } else if (action === 'trash' || action === 'move') {
    if (action === 'move' && current.path === target) return { ...current, unchanged: true };
    if (item.kind === 'dir') {
      if (target.startsWith(current.path + '/')) fail('invalid_path', '不能移入自身子目录');
      const children = all(`${selectNode} WHERE n.space=? AND n.deleted=0`, space)
        .filter(child => child.path.startsWith(current.path + '/'));
      if (children.length && action === 'trash' && !input.recursive) fail('not_empty', '仅可删除空目录');
      const oldDir = disk(space, current.path);
      if (action === 'trash') {
        // 先按深度倒序将非空目录下的子文件归档到历史区并删除，再删除空目录
        const sortedChildren = [...children].sort((a, b) => b.path.length - a.path.length);
        for (const child of sortedChildren) {
          if (child.kind === 'file') {
            const archived = archiveActiveToHistory(space, child, batch);
            const childPath = disk(space, child.path);
            if (fs.existsSync(childPath)) {
              fs.unlinkSync(childPath);
              if (archived) batch.push({ type: 'restore', path: childPath, backupPath: archived.histPath });
            }
            publish(space, { ...child, storage_key: archived ? archived.histKey : null, deleted: 1 }, { ...meta, action });
          } else {
            const childDir = disk(space, child.path);
            if (fs.existsSync(childDir)) {
              fs.rmdirSync(childDir);
              batch.push({ type: 'mkdir', path: childDir });
            }
            publish(space, { ...child, storage_key: null, deleted: 1 }, { ...meta, action });
          }
        }
        if (fs.existsSync(oldDir)) {
          fs.rmdirSync(oldDir);
          batch.push({ type: 'mkdir', path: oldDir });
        }
        item.storage_key = null;
      } else {
        for (const child of children) {
          if (child.kind === 'file') archiveActiveToHistory(space, child, batch);
        }
        const newDir = disk(space, target);
        if (fs.existsSync(oldDir)) {
          fs.mkdirSync(path.dirname(newDir), { recursive: true });
          fs.renameSync(oldDir, newDir);
          batch.push({ type: 'rename', from: newDir, to: oldDir });
        } else {
          fs.mkdirSync(newDir, { recursive: true });
          batch.push({ type: 'rmdir', path: newDir });
        }
        for (const child of children) {
          const nextPath = validPath(target + child.path.slice(current.path.length));
          publish(space, { ...child, path: nextPath, storage_key: child.kind === 'file' ? nextPath : null }, { ...meta, action });
        }
      }
    } else if (action === 'move') {
      const oldPath = disk(space, current.path);
      item.mime = validateBytes(target, fs.readFileSync(snapshot(current).filePath));
      archiveActiveToHistory(space, current, batch);
      const newPath = disk(space, target);
      fs.mkdirSync(path.dirname(newPath), { recursive: true });
      fs.renameSync(oldPath, newPath);
      batch.push({ type: 'rename', from: newPath, to: oldPath });
      item.storage_key = target;
    } else {
      const archived = archiveActiveToHistory(space, current, batch);
      const oldPath = disk(space, current.path);
      if (fs.existsSync(oldPath)) {
        fs.unlinkSync(oldPath);
        if (archived) batch.push({ type: 'restore', path: oldPath, backupPath: archived.histPath });
      }
      if (archived) item.storage_key = archived.histKey;
    }
    item.deleted = Number(action === 'trash');
  } else if (action === 'restore') {
    if (item.kind === 'file') {
      const { filePath } = snapshot(current, current.version);
      const targetPath = disk(space, target);
      writeFileAtomic(targetPath, fs.readFileSync(filePath));
      batch.push({ type: 'unlink', path: targetPath });
      item.storage_key = target;
      markStandaloneWorkspaceReady(space);
    } else {
      const targetDir = disk(space, target);
      fs.mkdirSync(targetDir, { recursive: true });
      batch.push({ type: 'rmdir', path: targetDir });
      item.storage_key = null;
      markStandaloneWorkspaceReady(space);
      // 还原文件夹时同步恢复其下未冲突的已删除子项
      const trashedChildren = all(`${selectNode} WHERE n.space=? AND n.deleted=1`, space)
        .filter(child => child.path.startsWith(current.path + '/'))
        .sort((a, b) => a.path.length - b.path.length);
      for (const child of trashedChildren) {
        if (atPath(space, child.path)) continue;
        if (child.kind === 'dir') {
          const childDir = disk(space, child.path);
          fs.mkdirSync(childDir, { recursive: true });
          batch.push({ type: 'rmdir', path: childDir });
          publish(space, { ...child, storage_key: null, deleted: 0 }, { ...meta, action });
        } else {
          try {
            const { filePath: childFile } = snapshot(child, child.version);
            const childTarget = disk(space, child.path);
            writeFileAtomic(childTarget, fs.readFileSync(childFile));
            batch.push({ type: 'unlink', path: childTarget });
            publish(space, { ...child, storage_key: child.path, deleted: 0 }, { ...meta, action });
          } catch {
            // 缺失历史副本的子文件跳过
          }
        }
      }
    }
    item.deleted = 0;
  } else if (action === 'mkdir') {
    const targetDir = disk(space, target);
    fs.mkdirSync(targetDir, { recursive: true });
    batch.push({ type: 'rmdir', path: targetDir });
    item.storage_key = null;
    markStandaloneWorkspaceReady(space);
  } else {
    fail('invalid_action', '不支持的文件操作');
  }
  const result = publish(space, item, { action, source: input.sourceVersion, ...meta });
  const parents = new Set();
  for (const name of [current?.path, target]) {
    if (!name) continue;
    let dir = path.posix.dirname(name);
    while (dir !== '.') { parents.add(dir); dir = path.posix.dirname(dir); }
  }
  for (const dir of parents) {
    const parent = atPath(space, dir);
    if (parent) publish(space, parent, { action: 'children' });
  }
  return result;
}

/**
 * 复制文件或非空文件夹到目标目录（重名自动按数字递增重命名）
 */
export function copyNode(space, id, targetDir = '', meta = {}) {
  const source = byId(id);
  if (!source || source.space !== space || source.deleted) fail('not_found', '源节点不存在');
  const cleanDir = targetDir ? validPath(targetDir) : '';
  if (cleanDir && atPath(space, cleanDir)?.kind !== 'dir') fail('not_found', '目标目录不存在');
  if (source.kind === 'dir' && (cleanDir === source.path || cleanDir.startsWith(source.path + '/'))) {
    fail('invalid_path', '不能将文件夹复制到自身或其子目录');
  }
  const baseName = path.posix.basename(source.path);
  const desiredRoot = cleanDir ? `${cleanDir}/${baseName}` : baseName;
  const created = [];
  try {
    return runTransaction(() => {
      const targetRoot = uniquePath(space, desiredRoot);
      if (source.kind === 'file') {
        const bytes = fs.readFileSync(snapshot(source).filePath);
        return mutate(space, { action: 'create', path: targetRoot, bytes }, { action: 'copy', ...meta }, created);
      }
      // 先快照子项列表，避免复制过程中产生无限递归
      const children = all(`${selectNode} WHERE n.space=? AND n.deleted=0`, space)
        .filter(child => child.path.startsWith(source.path + '/'))
        .sort((a, b) => a.path.length - b.path.length);
      const rootDirNode = mutate(space, { action: 'mkdir', path: targetRoot }, { action: 'copy', ...meta }, created);
      for (const child of children) {
        const rel = child.path.slice(source.path.length);
        const dest = validPath(targetRoot + rel);
        if (child.kind === 'dir') {
          mutate(space, { action: 'mkdir', path: dest }, { action: 'copy', ...meta }, created);
        } else {
          const bytes = fs.readFileSync(snapshot(child).filePath);
          mutate(space, { action: 'create', path: dest, bytes }, { action: 'copy', ...meta }, created);
        }
      }
      // 返回包含最新子项版本号的目录节点
      return byId(rootDirNode.id);
    });
  } catch (error) {
    rollbackBatch(created);
    throw error;
  }
}

/**
 * 确保相对目录链存在（用于拖拽上传文件夹时自动创建上级目录）
 */
export function ensureDirChain(space, dirPath, meta = {}, batch = null) {
  const clean = validPath(dirPath);
  const parts = clean.split('/');
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    const existing = atPath(space, acc);
    if (existing) {
      if (existing.kind !== 'dir') fail('already_exists', `路径冲突：${acc}`);
      continue;
    }
    mutate(space, { action: 'mkdir', path: acc }, meta, batch);
  }
}

/**
 * 判断目录是否完全不包含任何文件（仅允许空子目录）
 */
function hasAnyFile(dirPath) {
  if (!fs.existsSync(dirPath)) return false;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (hasAnyFile(full)) return true;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * 迁移旧版无日期前缀目录、blob_* 文件存储以及无文件的空聊天目录（幂等）
 */
export function migrateWorkspaceLayout() {
  if (!fs.existsSync(config.workspacesDir)) return;

  const findLegacySource = (space, dirName, storageKey) => {
    if (!storageKey) return null;
    if (storageKey.startsWith(HISTORY_KEY_PREFIX)) {
      const p = disk(space, storageKey);
      return fs.existsSync(p) ? p : null;
    }
    const candidates = [
      path.join(config.workspacesDir, dirName, storageKey),
      path.join(config.workspacesDir, space, storageKey),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };

  // 1. 迁移所有已有 workspace_nodes 的空间
  const spaces = all('SELECT DISTINCT space FROM workspace_nodes').map(row => row.space);
  for (const space of spaces) {
    let dirName = '';
    try {
      dirName = spaceDirName(space);
    } catch {
      continue;
    }
    const targetRoot = path.join(config.workspacesDir, dirName);
    const spaceNodes = all('SELECT * FROM workspace_nodes WHERE space=?', space);
    const activeVersionIds = new Set(spaceNodes.filter(node => !node.deleted && node.kind === 'file').map(node => node.version));

    // 将活跃文件写入真实相对路径
    for (const node of spaceNodes) {
      if (node.deleted) continue;
      if (node.kind === 'dir') {
        fs.mkdirSync(disk(space, node.path), { recursive: true });
        continue;
      }
      const ver = one('SELECT * FROM workspace_versions WHERE id=?', node.version);
      if (!ver?.storage_key) continue;
      if (ver.storage_key === node.path && fs.existsSync(disk(space, node.path))) continue;
      const src = findLegacySource(space, dirName, ver.storage_key);
      if (!src) continue;
      const dst = disk(space, node.path);
      if (path.resolve(src) !== path.resolve(dst)) {
        writeFileAtomic(dst, fs.readFileSync(src));
      }
      run('UPDATE workspace_versions SET storage_key=? WHERE id=?', node.path, ver.id);
    }

    // 将历史/已删除版本的旧文件归档到 workspace_history
    const oldVersions = all(`SELECT v.* FROM workspace_versions v
      JOIN workspace_nodes n ON n.id=v.node
      WHERE n.space=? AND v.storage_key IS NOT NULL`, space);
    const archivedByOldKey = new Map();
    for (const ver of oldVersions) {
      if (activeVersionIds.has(ver.id)) continue;
      if (ver.storage_key.startsWith(HISTORY_KEY_PREFIX)) continue;
      if (archivedByOldKey.has(ver.storage_key)) {
        run('UPDATE workspace_versions SET storage_key=? WHERE id=?', archivedByOldKey.get(ver.storage_key), ver.id);
        continue;
      }
      const src = findLegacySource(space, dirName, ver.storage_key);
      if (!src) continue;
      const histKey = `${HISTORY_KEY_PREFIX}${uid('hist')}`;
      const histPath = disk(space, histKey);
      fs.mkdirSync(path.dirname(histPath), { recursive: true });
      fs.copyFileSync(src, histPath);
      archivedByOldKey.set(ver.storage_key, histKey);
      run('UPDATE workspace_versions SET storage_key=? WHERE id=?', histKey, ver.id);
    }

    // 清理目标目录中残留的 blob_* 文件（确保只保留真实文件结构）
    if (fs.existsSync(targetRoot)) {
      for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
        if (entry.isFile() && LEGACY_BLOB_RE.test(entry.name)) {
          fs.rmSync(path.join(targetRoot, entry.name), { force: true });
        }
      }
    }

    // 清理已迁空的旧版无前缀目录
    const legacyDir = path.join(config.workspacesDir, space);
    if (legacyDir !== targetRoot && fs.existsSync(legacyDir)) {
      for (const entry of fs.readdirSync(legacyDir, { withFileTypes: true })) {
        const entryPath = path.join(legacyDir, entry.name);
        if (entry.isFile() && LEGACY_BLOB_RE.test(entry.name)) {
          fs.rmSync(entryPath, { force: true });
        }
      }
      if (!hasAnyFile(legacyDir)) {
        fs.rmSync(legacyDir, { recursive: true, force: true });
      }
    }
  }

  // 2. 清理没有任何文件的聊天目录（旧版提前创建的空目录）
  const convRows = all('SELECT id, project_id FROM conversations WHERE deleted_at IS NULL');
  for (const conv of convRows) {
    const hasNodes = one('SELECT 1 FROM workspace_nodes WHERE space=? AND deleted=0 LIMIT 1', conv.id);
    if (hasNodes) continue;
    for (const dir of findSpaceDirs(conv.id)) {
      if (!hasAnyFile(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    run('UPDATE conversations SET workspace_ready=0 WHERE id=?', conv.id);
  }
}

export function template(agent) {
  if (!one('SELECT id FROM agents WHERE id=?', agent)) fail('not_found', '助手不存在');
  const row = one('SELECT * FROM workspace_templates WHERE agent=?', agent);
  return { version: row?.version || null, entries: JSON.parse(row?.entries || '[]') };
}

export function templateBytes(entry) {
  return entry.base64 ? Buffer.from(entry.base64, 'base64') : Buffer.from(entry.content || '');
}

export function importTemplate(space, agent, version, rename = false, batch = null) {
  const current = template(agent);
  checkVersion(current, version);
  const runImport = created => {
    const skipped = [];
    for (const entry of current.entries) {
      const existing = atPath(space, entry.path);
      if (existing && (entry.kind === 'dir' || !rename)) {
        if (existing.kind !== entry.kind) fail('already_exists', `路径类型冲突：${entry.path}`);
        skipped.push(entry.path);
        continue;
      }
      mutate(space, { action: entry.kind === 'dir' ? 'mkdir' : 'create', path: uniquePath(space, entry.path), bytes: templateBytes(entry) },
        { action: 'template', source: version }, created);
    }
    return skipped;
  };
  if (batch) return runImport(batch);
  const created = [];
  try {
    return runTransaction(() => runImport(created));
  } catch (error) {
    rollbackBatch(created);
    throw error;
  }
}

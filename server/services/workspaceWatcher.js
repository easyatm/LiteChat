import fs from 'node:fs';
import path from 'node:path';
import { runTransaction } from '../db.js';
import { logger } from '../logger.js';
import { atPath, digest, disk, one, publish, uid, validPath, validateBytes } from './workspace.js';

// 实时监视活跃工作区磁盘目录变化，将外部编辑器对文件的增/删/改同步入库并触发 WebSocket 广播

const watchers = new Map(); // space -> { watcher, rootDir, refs, timers: Map<string, Timeout> }
const suppressMap = new Map(); // `${space}::${relPath}` -> expireAtMs

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const TEMP_FILE_RE = /\.tmp_[\w-]+$|\.~tmp$|\.swp$|\.swx$|~$|^~\$/;

/**
 * 标记一次由 LiteChat 自身发起的磁盘写入，短暂抑制 fs.watch 回声
 */
export function markInternalWrite(space, relPath, ttlMs = 600) {
  if (!space || !relPath) return;
  const key = `${space}::${String(relPath).replace(/\\/g, '/')}`;
  const expireAt = Date.now() + ttlMs;
  suppressMap.set(key, expireAt);
  if (suppressMap.size > 500) {
    const now = Date.now();
    for (const [k, v] of suppressMap) {
      if (v <= now) suppressMap.delete(k);
    }
  }
}

function isSuppressed(space, relPath) {
  const key = `${space}::${relPath}`;
  const until = suppressMap.get(key);
  if (!until) return false;
  if (until <= Date.now()) {
    suppressMap.delete(key);
    return false;
  }
  return true;
}

function normalizeRelPath(raw) {
  const rel = String(raw || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || IGNORED_NAMES.has(p) || TEMP_FILE_RE.test(p))) {
    return '';
  }
  return rel;
}

function ensureParentDirNodes(space, relPath) {
  const parts = relPath.split('/');
  parts.pop();
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    if (!atPath(space, acc)) {
      publish(space, { id: uid('node'), path: acc, kind: 'dir', storage_key: null, size: 0, mime: '' }, {
        action: 'external_mkdir',
        actor: '外部',
      });
    }
  }
}

/**
 * 将磁盘上的单条路径变化同步至 workspace_nodes / workspace_versions
 */
export function syncDiskPath(space, rawRelPath) {
  const relPath = normalizeRelPath(rawRelPath);
  if (!relPath) return false;
  if (isSuppressed(space, relPath)) return false;

  try {
    validPath(relPath);
  } catch {
    return false;
  }

  let fullPath;
  try {
    fullPath = disk(space, relPath);
  } catch {
    return false;
  }

  const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) return false;

  const existing = atPath(space, relPath);

  if (stat?.isFile()) {
    let bytes;
    try {
      bytes = fs.readFileSync(fullPath);
    } catch {
      return false;
    }
    const hash = digest(bytes);
    // 内容摘要一致则忽略（如编辑器 touch 或自身写入回声）
    if (existing?.kind === 'file' && existing.digest === hash) {
      return false;
    }
    let mime;
    try {
      mime = validateBytes(relPath, bytes);
    } catch {
      return false;
    }
    runTransaction(() => {
      ensureParentDirNodes(space, relPath);
      const item = existing?.kind === 'file'
        ? { ...existing, storage_key: relPath, size: bytes.length, mime, digest: hash, deleted: 0 }
        : { id: uid('node'), path: relPath, kind: 'file', storage_key: relPath, size: bytes.length, mime, digest: hash, deleted: 0 };
      publish(space, item, {
        action: existing?.kind === 'file' ? 'external_save' : 'external_create',
        actor: '外部',
      });
    });
    return true;
  }

  if (stat?.isDirectory()) {
    if (existing) return false;
    runTransaction(() => {
      ensureParentDirNodes(space, relPath);
      publish(space, { id: uid('node'), path: relPath, kind: 'dir', storage_key: null, size: 0, mime: '', deleted: 0 }, {
        action: 'external_mkdir',
        actor: '外部',
      });
    });
    return true;
  }

  // 文件或目录在磁盘上已不存在
  if (!existing) return false;
  runTransaction(() => {
    publish(space, { ...existing, storage_key: null, deleted: 1 }, {
      action: 'external_delete',
      actor: '外部',
    });
  });
  return true;
}

function scheduleSync(space, relPath) {
  const entry = watchers.get(space);
  if (!entry) return;
  const clean = normalizeRelPath(relPath);
  if (!clean) return;
  const prev = entry.timers.get(clean);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    entry.timers.delete(clean);
    try {
      syncDiskPath(space, clean);
    } catch (err) {
      logger.warn('WATCHER', '同步外部文件变更失败', { space, path: clean, err: err?.message });
    }
  }, 220);
  timer.unref?.();
  entry.timers.set(clean, timer);
}

/**
 * 订阅指定空间的磁盘监视（引用计数）
 */
export function watchSpaceDisk(space) {
  if (!space || !/^[\w-]+$/.test(space)) return;
  const existing = watchers.get(space);
  if (existing) {
    existing.refs += 1;
    return;
  }
  // 确认空间存在再创建监视
  const existsProject = one('SELECT id FROM projects WHERE id=?', space);
  const existsConv = !existsProject && one('SELECT id FROM conversations WHERE id=? AND project_id IS NULL AND deleted_at IS NULL', space);
  if (!existsProject && !existsConv) return;

  let rootDir;
  try {
    rootDir = disk(space);
  } catch {
    return;
  }
  if (!fs.existsSync(rootDir)) {
    if (existsProject) {
      try {
        fs.mkdirSync(rootDir, { recursive: true });
      } catch {
        return;
      }
    } else {
      return;
    }
  }

  try {
    const watcher = fs.watch(rootDir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      scheduleSync(space, String(filename));
    });
    watcher.on('error', (err) => {
      logger.warn('WATCHER', '磁盘监视异常', { space, err: err?.message });
    });
    watchers.set(space, { watcher, rootDir, refs: 1, timers: new Map() });
  } catch (err) {
    logger.warn('WATCHER', '无法启用磁盘监视', { space, err: err?.message });
  }
}

/**
 * 取消订阅指定空间的磁盘监视（引用归零时释放）
 */
export function unwatchSpaceDisk(space) {
  if (!space) return;
  const entry = watchers.get(space);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  for (const timer of entry.timers.values()) clearTimeout(timer);
  entry.timers.clear();
  try {
    entry.watcher.close();
  } catch {
    // 忽略关闭异常
  }
  watchers.delete(space);
}

/**
 * 服务关闭时释放全部磁盘监视器
 */
export function closeAllSpaceWatchers() {
  for (const [, entry] of watchers) {
    for (const timer of entry.timers.values()) clearTimeout(timer);
    entry.timers.clear();
    try {
      entry.watcher.close();
    } catch {
      // 忽略关闭异常
    }
  }
  watchers.clear();
}

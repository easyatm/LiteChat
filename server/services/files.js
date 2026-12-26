import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb, runTransaction } from '../db.js';
import { allowedTextExts, inspectImageBuffer, inspectTextBuffer } from './imageHelper.js';
import { byId, digest, disk, findSpaceDirs, historyDir, isBinaryMime, mutate, one, publish, rollbackBatch, run, snapshot, spaceFor, uid, uniquePath } from './workspace.js';

const originLabelMap = {
  upload: '用户上传',
  output: '助手生成',
  tool: '工具产出',
};

export function getOriginLabel(origin) {
  return originLabelMap[origin] || origin;
}

function ensureBaseDirs() {
  fs.mkdirSync(config.workspacesDir, { recursive: true });
  fs.mkdirSync(config.draftsDir, { recursive: true });
}

/**
 * 校验目标路径严格位于指定根目录之内（解析真实路径，拒绝符号链接越界）
 */
function assertInsideRoot(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('非法文件路径');
  }
  if (fs.existsSync(resolvedTarget)) {
    const stat = fs.lstatSync(resolvedTarget);
    if (stat.isSymbolicLink()) {
      throw new Error('禁止访问符号链接');
    }
    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedTarget);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('路径超出允许目录边界');
    }
  }
  return resolvedTarget;
}

/**
 * 安全清理原始文件名（仅用于展示，绝不用于文件系统路径）
 */
export function sanitizeDisplayName(rawName) {
  const base = path.basename(String(rawName || 'file')).replace(/[\r\n\0<>:"/\\|?*]+/g, '_').trim();
  return (base || 'file').slice(0, 120);
}

/**
 * 确保会话所属资料空间存在
 */
export function ensureConversationWorkspace(conversationId) {
  ensureBaseDirs();
  if (!conversationId || !/^[a-zA-Z0-9_-]{4,64}$/.test(conversationId)) {
    throw new Error('无效的会话标识');
  }
  const convRoot = disk(spaceFor(conversationId));
  fs.mkdirSync(convRoot, { recursive: true });
  getDb().prepare('UPDATE conversations SET workspace_ready = 1 WHERE id = ?').run(conversationId);
  return convRoot;
}

/**
 * 校验并保存草稿附件（发送前暂存，不进入资料空间）
 */
export function saveDraftUpload(buffer, originalName) {
  ensureBaseDirs();
  const displayName = sanitizeDisplayName(originalName);
  const ext = path.extname(displayName).toLowerCase();
  const isImageExt = ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext);

  let inspected;
  let isImage = false;
  if (isImageExt) {
    inspected = inspectImageBuffer(buffer);
    isImage = true;
  } else if (allowedTextExts.has(ext)) {
    inspected = inspectTextBuffer(buffer, ext);
  } else {
    // 尝试按魔数识别未带正确扩展名的图片，避免伪造扩展名放行
    const maybeImg = inspectImageBuffer(buffer);
    if (maybeImg.ok) {
      inspected = maybeImg;
      isImage = true;
    } else {
      return {
        ok: false,
        error: '仅支持 PNG、JPEG、GIF、WebP 图片（≤10 MB）或 UTF-8 的 TXT、MD、CSV、JSON、HTML、CSS、JS、SVG（≤1 MB）',
      };
    }
  }

  if (!inspected.ok) {
    return { ok: false, error: inspected.error };
  }

  const id = `drf_${crypto.randomBytes(12).toString('base64url')}`;
  const storageKey = `${id}${inspected.ext}`;
  const targetPath = assertInsideRoot(config.draftsDir, path.join(config.draftsDir, storageKey));
  const tmpPath = `${targetPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    throw err;
  }

  const now = Date.now();
  const expiresAt = now + config.draftTtlMs;
  getDb()
    .prepare(
      `INSERT INTO draft_uploads(id, storage_key, original_name, mime_type, ext, size_bytes, is_image, width, height, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      storageKey,
      displayName,
      inspected.mime,
      inspected.ext,
      buffer.length,
      isImage ? 1 : 0,
      inspected.width || null,
      inspected.height || null,
      now,
      expiresAt,
    );

  return {
    ok: true,
    draft: {
      id,
      name: displayName,
      mimeType: inspected.mime,
      ext: inspected.ext,
      sizeBytes: buffer.length,
      isImage,
      width: inspected.width || null,
      height: inspected.height || null,
    },
  };
}

/**
 * 读取草稿附件元信息与磁盘字节
 */
export function getDraftFile(draftId) {
  const row = getDb().prepare('SELECT * FROM draft_uploads WHERE id = ?').get(draftId);
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    deleteDraftFile(draftId);
    return null;
  }
  const filePath = assertInsideRoot(config.draftsDir, path.join(config.draftsDir, row.storage_key));
  if (!fs.existsSync(filePath)) return null;
  return { row, filePath };
}

/**
 * 删除草稿附件（用于用户在草稿中移除）
 */
export function deleteDraftFile(draftId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM draft_uploads WHERE id = ?').get(draftId);
  if (!row) return false;
  db.prepare('DELETE FROM draft_uploads WHERE id = ?').run(draftId);
  try {
    const filePath = assertInsideRoot(config.draftsDir, path.join(config.draftsDir, row.storage_key));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // 忽略删除异常
  }
  return true;
}

/**
 * 校验并归档草稿附件到会话工作目录（原子写入后发布索引）
 */
export function archiveDraftsToConversation({ conversationId, messageId, draftIds, references = [], directory = '' }) {
  if (draftIds.length + references.length > config.maxAttachmentsPerMessage) {
    throw new Error(`每次最多附带 ${config.maxAttachmentsPerMessage} 个附件`);
  }
  const uniqueIds = [...new Set(draftIds)];
  const db = getDb();
  const space = spaceFor(conversationId);

  // 先校验所有草稿存在且未过期
  const items = [];
  for (const draftId of uniqueIds) {
    const draft = getDraftFile(draftId);
    if (!draft) {
      throw new Error('引用的附件不存在或已过期，请重新上传');
    }
    items.push(draft);
  }

  const copiedPaths = [];
  try {
    const published = runTransaction((tx) => {
      const out = [];
      for (const ref of references) {
        const node = byId(ref.id);
        if (node?.space !== space || node.deleted || !ref.version) throw new Error('无效的文件引用');
        out.push(linkFile(conversationId, messageId, node, ref.version));
      }
      for (const { row, filePath } of items) {
        const name = directory ? `${directory}/${row.original_name}` : row.original_name;
        const node = mutate(space, { action: 'create', path: uniquePath(space, name), bytes: fs.readFileSync(filePath) },
          { action: 'upload', conversation: conversationId, message: messageId }, copiedPaths);
        out.push(linkFile(conversationId, messageId, node, node.version, row));
        tx.prepare('DELETE FROM draft_uploads WHERE id = ?').run(row.id);
      }
      return out;
    }, db);

    // 事务成功后删除草稿磁盘文件
    for (const item of items) {
      try {
        fs.unlinkSync(item.filePath);
      } catch {
        // 忽略清理失败
      }
    }
    return published;
  } catch (err) {
    // 任一步失败则回滚已写入文件
    rollbackBatch(copiedPaths);
    throw err;
  }
}

/**
 * 归档助手生成或工具产出的文件（仅在确实收到有效字节内容时调用）
 */
export function saveWorkspaceArtifact({ conversationId, messageId, origin, originalName, buffer }) {
  if (!['output', 'tool'].includes(origin)) {
    throw new Error('无效的产物来源');
  }
  const displayName = sanitizeDisplayName(originalName);
  const space = spaceFor(conversationId);
  const created = [];
  try {
    return runTransaction(() => {
      const node = mutate(space, { action: 'create', path: uniquePath(space, displayName), bytes: buffer },
        { action: origin, actor: getOriginLabel(origin), conversation: conversationId, message: messageId }, created);
      return linkFile(conversationId, messageId, node, node.version, {}, origin);
    });
  } catch (err) {
    rollbackBatch(created);
    throw err;
  }
}

function linkFile(conversation, message, node, version, image = {}, origin = 'upload') {
  const { entry } = snapshot(node, version);
  const id = uid('ref');
  run(`INSERT INTO workspace_files(id,conversation_id,message_id,origin,original_name,storage_key,mime_type,ext,size_bytes,is_image,width,height,created_at,node_id,file_version)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, conversation, message, origin, entry.path, entry.storage_key, entry.mime,
    path.extname(entry.path), entry.size, Number(entry.mime.startsWith('image/')), image.width || null, image.height || null, Date.now(), node.id, version);
  return formatFileDto(one('SELECT * FROM workspace_files WHERE id=?', id));
}

export function migrateAttachments() {
  const rows = getDb().prepare(`SELECT f.* FROM workspace_files f JOIN conversations c ON c.id=f.conversation_id
    WHERE f.node_id IS NULL AND f.deleted_at IS NULL AND c.deleted_at IS NULL ORDER BY f.created_at,f.id`).all();
  if (!rows.length) return;
  runTransaction(() => {
    for (const row of rows) {
      const space = spaceFor(row.conversation_id);
      const legacyPath = path.join(config.workspacesDir, space, row.storage_key);
      const currentPath = disk(space, row.storage_key);
      const filePath = fs.existsSync(currentPath) ? currentPath : legacyPath;
      if (!fs.existsSync(filePath) || fs.statSync(filePath).size !== row.size_bytes) {
        console.warn('附件缺失或大小异常，保留旧索引', row.id);
        continue;
      }
      const bytes = fs.readFileSync(filePath);
      const name = uniquePath(space, sanitizeDisplayName(row.original_name).replace(/[\x00-\x1f]|\.+$/g, '_'));
      const targetPath = disk(space, name);
      if (path.resolve(filePath) !== path.resolve(targetPath)) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.copyFileSync(filePath, targetPath);
      }
      const node = publish(space, { id: row.id, path: name, kind: 'file', storage_key: name,
        mime: row.mime_type, size: row.size_bytes, digest: digest(bytes) },
      { action: row.origin, conversation: row.conversation_id, message: row.message_id, created: row.created_at, actor: getOriginLabel(row.origin) });
      run('UPDATE conversations SET workspace_ready=1 WHERE id=? AND project_id IS NULL', space);
      run('UPDATE workspace_files SET node_id=?,file_version=? WHERE id=?', node.id, node.version, row.id);
    }
  });
}

export function formatFileDto(row) {
  return {
    id: row.node_id || row.id,
    version: row.file_version,
    conversationId: row.conversation_id,
    messageId: row.message_id || '',
    origin: row.origin,
    originLabel: originLabelMap[row.origin] || row.origin,
    name: row.original_name,
    mimeType: row.mime_type,
    ext: row.ext,
    sizeBytes: row.size_bytes,
    isImage: Boolean(row.is_image),
    width: row.width || null,
    height: row.height || null,
    createdAt: row.created_at,
  };
}

/**
 * 根据资源 ID 获取受控文件元信息和真实磁盘路径（校验会话与索引未删除）
 */
export function getWorkspaceFileById(fileId, version) {
  const node = byId(fileId);
  if (!node || (node.deleted && !version)) return null;
  const { entry, filePath } = snapshot(node, version);
  return { row: { original_name: path.posix.basename(entry.path), mime_type: entry.mime, is_image: entry.mime.startsWith('image/'), is_binary: isBinaryMime(entry.mime) }, filePath };
}

/**
 * 读取已归档文件用于构造模型 Responses API 输入（仅限当前消息显式附带的文件）
 */
export function readWorkspaceFileForModel(fileRowOrId) {
  const id = typeof fileRowOrId === 'string' ? fileRowOrId : fileRowOrId.id;
  const found = getWorkspaceFileById(id, fileRowOrId.version);
  if (!found) return null;
  const buf = fs.readFileSync(found.filePath);
  if (found.row.is_image) {
    return {
      isImage: true,
      name: found.row.original_name,
      dataUrl: `data:${found.row.mime_type};base64,${buf.toString('base64')}`,
    };
  }
  return {
    isImage: false,
    name: found.row.original_name,
    text: buf.toString('utf8'),
  };
}

/**
 * 按会话/来源/搜索词/游标查询资料空间与对话文件
 * 同时返回会话文件夹根列表（含空目录与文件数）
 */
export function queryWorkspaceFiles({ conversationId = '', origin = '', q = '', cursor = '', limit = 100 } = {}) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 100));
  const search = String(q || '').trim().toLowerCase();

  // 会话根列表（含空目录和文件总数）
  const convParams = [];
  let convSql = `SELECT id, title, source, read_only, agent_name_snapshot, created_at, updated_at
                 FROM conversations WHERE deleted_at IS NULL`;
  if (conversationId) {
    convSql += ' AND id = ?';
    convParams.push(conversationId);
  }
  convSql += ' ORDER BY updated_at DESC';
  const convRows = db.prepare(convSql).all(...convParams);

  // 文件列表查询
  const fileParams = [];
  let fileSql = `SELECT f.*, c.title AS conv_title, c.source AS conv_source
                 FROM workspace_files f
                 JOIN conversations c ON c.id = f.conversation_id
                 WHERE f.deleted_at IS NULL AND c.deleted_at IS NULL`;
  if (conversationId) {
    fileSql += ' AND f.conversation_id = ?';
    fileParams.push(conversationId);
  }
  if (origin && ['upload', 'output', 'tool'].includes(origin)) {
    fileSql += ' AND f.origin = ?';
    fileParams.push(origin);
  }
  if (cursor) {
    const cursorTime = Number.parseInt(cursor, 10);
    if (Number.isFinite(cursorTime)) {
      fileSql += ' AND f.created_at < ?';
      fileParams.push(cursorTime);
    }
  }
  fileSql += ' ORDER BY f.created_at DESC LIMIT ?';
  fileParams.push(safeLimit + 1);

  let fileRows = db.prepare(fileSql).all(...fileParams);
  const hasMore = fileRows.length > safeLimit;
  if (hasMore) fileRows = fileRows.slice(0, safeLimit);

  // 统计每个会话未过滤时的文件总数（供树形角标使用）
  const countsMap = new Map();
  const countRows = db
    .prepare(
      `SELECT conversation_id, origin, COUNT(*) AS cnt
       FROM workspace_files
       WHERE deleted_at IS NULL
       GROUP BY conversation_id, origin`,
    )
    .all();
  for (const r of countRows) {
    if (!countsMap.has(r.conversation_id)) {
      countsMap.set(r.conversation_id, { total: 0, upload: 0, output: 0, tool: 0 });
    }
    const stat = countsMap.get(r.conversation_id);
    stat[r.origin] = r.cnt;
    stat.total += r.cnt;
  }

  // 若带关键词 q：支持匹配文件名、来源标签、会话标题
  let filteredFiles = fileRows;
  let filteredConvs = convRows;
  if (search) {
    const matchingConvIds = new Set();
    for (const c of convRows) {
      if (!conversationId && c.title.toLowerCase().includes(search)) {
        matchingConvIds.add(c.id);
      }
    }
    filteredFiles = fileRows.filter((f) => {
      const originLabel = originLabelMap[f.origin] || '';
      return (
        matchingConvIds.has(f.conversation_id) ||
        f.original_name.toLowerCase().includes(search) ||
        originLabel.toLowerCase().includes(search) ||
        f.origin.toLowerCase().includes(search) ||
        f.conv_title.toLowerCase().includes(search)
      );
    });
    const hasFileConvIds = new Set(filteredFiles.map((f) => f.conversation_id));
    filteredConvs = convRows.filter(
      (c) => matchingConvIds.has(c.id) || hasFileConvIds.has(c.id),
    );
  }

  const folders = filteredConvs.map((c) => {
    const stat = countsMap.get(c.id) || { total: 0, upload: 0, output: 0, tool: 0 };
    return {
      id: c.id,
      title: c.title,
      source: c.source,
      readOnly: Boolean(c.read_only),
      agentName: c.agent_name_snapshot,
      fileCount: stat.total,
      counts: stat,
      createdAt: c.created_at,
      updatedAt: c.updated_at,
    };
  });

  const files = filteredFiles.map((f) => ({
    ...formatFileDto(f),
    conversationTitle: f.conv_title,
    conversationSource: f.conv_source,
  }));

  const nextCursor = hasMore && fileRows.length > 0 ? String(fileRows.at(-1).created_at) : null;
  return { folders, files, nextCursor };
}

/**
 * 清理指定会话或项目的工作目录与历史副本（兼容带日期前缀目录和旧版纯 ID 目录）
 */
export function removeConversationWorkspaceDir(conversationId) {
  if (!conversationId || !/^[a-zA-Z0-9_-]{4,64}$/.test(conversationId)) return false;
  for (const convRoot of findSpaceDirs(conversationId)) {
    const safeRoot = assertInsideRoot(config.workspacesDir, convRoot);
    fs.rmSync(safeRoot, { recursive: true, force: true });
  }
  const histRoot = path.join(historyDir(), conversationId);
  if (fs.existsSync(histRoot)) {
    const safeHist = assertInsideRoot(historyDir(), histRoot);
    fs.rmSync(safeHist, { recursive: true, force: true });
  }
  return true;
}

/**
 * 清理过期的未发送草稿附件
 */
export function cleanupExpiredDrafts() {
  ensureBaseDirs();
  const db = getDb();
  const now = Date.now();
  const rows = db.prepare('SELECT id, storage_key FROM draft_uploads WHERE expires_at <= ?').all(now);
  for (const row of rows) {
    try {
      const filePath = assertInsideRoot(config.draftsDir, path.join(config.draftsDir, row.storage_key));
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // 忽略单个文件失败
    }
    db.prepare('DELETE FROM draft_uploads WHERE id = ?').run(row.id);
  }
  return rows.length;
}

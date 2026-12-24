import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { getDb, runTransaction } from '../db.js';
import { getTextMimeByExt, inspectImageBuffer, inspectTextBuffer } from './imageHelper.js';

// 独立会话工作目录管理与附件归档（防路径穿越、防符号链接越界）

const originDirMap = {
  upload: 'uploads',
  output: 'outputs',
  tool: 'tools',
};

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
 * 确保存储会话工作目录及三个分区目录存在
 */
export function ensureConversationWorkspace(conversationId) {
  ensureBaseDirs();
  if (!conversationId || !/^[a-zA-Z0-9_-]{4,64}$/.test(conversationId)) {
    throw new Error('无效的会话标识');
  }
  const convRoot = assertInsideRoot(config.workspacesDir, path.join(config.workspacesDir, conversationId));
  fs.mkdirSync(convRoot, { recursive: true });
  for (const sub of Object.values(originDirMap)) {
    const subDir = assertInsideRoot(convRoot, path.join(convRoot, sub));
    fs.mkdirSync(subDir, { recursive: true });
  }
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
  } else if (['.txt', '.md', '.csv', '.json'].includes(ext)) {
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
        error: '仅支持 PNG、JPEG、GIF、WebP 图片（≤10 MB）或 UTF-8 的 TXT、MD、CSV、JSON 文本（≤1 MB）',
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
export function archiveDraftsToConversation({ conversationId, messageId, draftIds }) {
  if (!Array.isArray(draftIds) || draftIds.length === 0) return [];
  if (draftIds.length > config.maxAttachmentsPerMessage) {
    throw new Error(`每次最多附带 ${config.maxAttachmentsPerMessage} 个附件`);
  }
  const uniqueIds = [...new Set(draftIds)];
  const db = getDb();
  const convRoot = ensureConversationWorkspace(conversationId);
  const uploadDir = assertInsideRoot(convRoot, path.join(convRoot, originDirMap.upload));

  // 先校验所有草稿存在且未过期
  const items = [];
  for (const draftId of uniqueIds) {
    const draft = getDraftFile(draftId);
    if (!draft) {
      throw new Error('引用的附件不存在或已过期，请重新上传');
    }
    items.push(draft);
  }

  const archived = [];
  const copiedPaths = [];
  try {
    for (const { row, filePath } of items) {
      const fileId = `fil_${crypto.randomBytes(12).toString('base64url')}`;
      const storageKey = `${originDirMap.upload}/${fileId}${row.ext}`;
      const destPath = assertInsideRoot(uploadDir, path.join(convRoot, storageKey));
      fs.copyFileSync(filePath, destPath);
      copiedPaths.push(destPath);
      archived.push({ fileId, storageKey, row, srcPath: filePath });
    }

    const now = Date.now();
    const published = runTransaction((tx) => {
      const out = [];
      for (const item of archived) {
        tx.prepare(
          `INSERT INTO workspace_files(id, conversation_id, message_id, origin, original_name, storage_key, mime_type, ext, size_bytes, is_image, width, height, created_at)
           VALUES (?, ?, ?, 'upload', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          item.fileId,
          conversationId,
          messageId,
          item.row.original_name,
          item.storageKey,
          item.row.mime_type,
          item.row.ext,
          item.row.size_bytes,
          item.row.is_image,
          item.row.width,
          item.row.height,
          now,
        );
        tx.prepare('DELETE FROM draft_uploads WHERE id = ?').run(item.row.id);
        out.push({
          id: item.fileId,
          conversationId,
          messageId,
          origin: 'upload',
          originLabel: originLabelMap.upload,
          name: item.row.original_name,
          mimeType: item.row.mime_type,
          ext: item.row.ext,
          sizeBytes: item.row.size_bytes,
          isImage: Boolean(item.row.is_image),
          width: item.row.width,
          height: item.row.height,
          createdAt: now,
        });
      }
      return out;
    }, db);

    // 事务成功后删除草稿磁盘文件
    for (const item of archived) {
      try {
        if (fs.existsSync(item.srcPath)) fs.unlinkSync(item.srcPath);
      } catch {
        // 忽略清理失败
      }
    }
    return published;
  } catch (err) {
    // 任一步失败则清理已复制文件
    for (const p of copiedPaths) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // 忽略清理失败
      }
    }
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
  let ext = path.extname(displayName).toLowerCase();
  const isImageExt = ['.png', '.jpg', '.jpeg', '.gif', '.webp'].includes(ext);

  let mimeType;
  let isImage = false;
  let width = null;
  let height = null;

  if (isImageExt) {
    const img = inspectImageBuffer(buffer);
    if (!img.ok) throw new Error(img.error);
    mimeType = img.mime;
    ext = img.ext;
    isImage = true;
    width = img.width;
    height = img.height;
  } else {
    if (!['.txt', '.md', '.csv', '.json'].includes(ext)) {
      ext = '.txt';
    }
    const txt = inspectTextBuffer(buffer, ext);
    if (!txt.ok) throw new Error(txt.error);
    mimeType = txt.mime || getTextMimeByExt(ext);
  }

  const convRoot = ensureConversationWorkspace(conversationId);
  const subDir = originDirMap[origin];
  const fileId = `fil_${crypto.randomBytes(12).toString('base64url')}`;
  const storageKey = `${subDir}/${fileId}${ext}`;
  const targetPath = assertInsideRoot(convRoot, path.join(convRoot, storageKey));
  const tmpPath = `${targetPath}.tmp`;

  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略
    }
    throw err;
  }

  const now = Date.now();
  try {
    getDb()
      .prepare(
        `INSERT INTO workspace_files(id, conversation_id, message_id, origin, original_name, storage_key, mime_type, ext, size_bytes, is_image, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fileId,
        conversationId,
        messageId,
        origin,
        displayName,
        storageKey,
        mimeType,
        ext,
        buffer.length,
        isImage ? 1 : 0,
        width,
        height,
        now,
      );
  } catch (err) {
    try {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    } catch {
      // 忽略
    }
    throw err;
  }

  return formatFileDto({
    id: fileId,
    conversation_id: conversationId,
    message_id: messageId,
    origin,
    original_name: displayName,
    mime_type: mimeType,
    ext,
    size_bytes: buffer.length,
    is_image: isImage ? 1 : 0,
    width,
    height,
    created_at: now,
  });
}

export function formatFileDto(row) {
  return {
    id: row.id,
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
export function getWorkspaceFileById(fileId) {
  const row = getDb()
    .prepare(
      `SELECT f.*, c.title AS conv_title, c.source AS conv_source, c.deleted_at AS conv_deleted_at
       FROM workspace_files f
       JOIN conversations c ON c.id = f.conversation_id
       WHERE f.id = ? AND f.deleted_at IS NULL AND c.deleted_at IS NULL`,
    )
    .get(fileId);
  if (!row) return null;
  const convRoot = assertInsideRoot(config.workspacesDir, path.join(config.workspacesDir, row.conversation_id));
  const filePath = assertInsideRoot(convRoot, path.join(convRoot, row.storage_key));
  if (!fs.existsSync(filePath)) return null;
  return { row, filePath };
}

/**
 * 读取已归档文件用于构造模型 Responses API 输入（仅限当前消息显式附带的文件）
 */
export function readWorkspaceFileForModel(fileRowOrId) {
  const id = typeof fileRowOrId === 'string' ? fileRowOrId : fileRowOrId.id;
  const found = getWorkspaceFileById(id);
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
 * 清理指定会话的工作目录（用于删除对话后回收磁盘空间）
 */
export function removeConversationWorkspaceDir(conversationId) {
  if (!conversationId || !/^[a-zA-Z0-9_-]{4,64}$/.test(conversationId)) return false;
  const convRoot = path.join(config.workspacesDir, conversationId);
  if (!fs.existsSync(convRoot)) return true;
  const safeRoot = assertInsideRoot(config.workspacesDir, convRoot);
  fs.rmSync(safeRoot, { recursive: true, force: true });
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

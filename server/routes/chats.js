import express from 'express';
import { getDb, runTransaction } from '../db.js';
import {
  conversationHasImages,
  formatConversationDto,
  getConversationMessagesDto,
  getModelWithProvider,
  getPendingToolCall,
  isConversationBusy,
  stopConversationJob,
} from '../services/chat.js';
import { removeConversationWorkspaceDir } from '../services/files.js';
import { changes } from '../services/workspace.js';
import { normalizeReasoningEffort } from '../services/upstream.js';
import { requireSameOriginAndCsrf, requireWebAuth } from './middleware.js';

const router = express.Router();
router.use(requireWebAuth, requireSameOriginAndCsrf);

/**
 * 会话列表与跨来源搜索
 * 支持 ?source=web|siri&q=关键词
 */
router.get('/', (req, res) => {
  const db = getDb();
  const source = String(req.query.source || '').trim();
  const q = String(req.query.q || '').trim().toLowerCase();

  const params = [];
  let sql = `SELECT * FROM conversations WHERE deleted_at IS NULL`;
  if (req.query.project_id) {
    sql += ' AND project_id = ?';
    params.push(String(req.query.project_id));
  } else if (!q) sql += ' AND project_id IS NULL';
  if (source === 'web' || source === 'siri') {
    sql += ' AND source = ?';
    params.push(source);
  }
  sql += ' ORDER BY updated_at DESC';

  let rows = db.prepare(sql).all(...params);

  if (q) {
    // 匹配标题或任一可见消息正文
    const matchedIds = new Set(
      db
        .prepare(
          `SELECT DISTINCT conversation_id FROM messages
           WHERE is_active = 1 AND lower(content_text) LIKE ?`,
        )
        .all(`%${q}%`)
        .map((r) => r.conversation_id),
    );
    rows = rows.filter(
      (c) => c.title.toLowerCase().includes(q) || matchedIds.has(c.id),
    );
  }

  // 附带文件计数用于删除对话提示
  const counts = new Map(
    db
      .prepare(
        `SELECT space AS conversation_id, COUNT(*) AS cnt FROM workspace_nodes
         WHERE kind='file' GROUP BY space`,
      )
      .all()
      .map((r) => [r.conversation_id, r.cnt]),
  );

  res.json({
    chats: rows.map((c) => ({
      ...formatConversationDto(c),
      fileCount: counts.get(c.id) || 0,
    })),
  });
});

/**
 * 获取单个会话详情与完整消息历史
 */
router.get('/:id', (req, res) => {
  const db = getDb();
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!conv) {
    res.status(404).json({ error: '对话不存在' });
    return;
  }
  const fileCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM workspace_nodes WHERE space=? AND kind='file'")
    .get(conv.id);

  res.json({
    conversation: {
      ...formatConversationDto(conv),
      fileCount: fileCountRow?.cnt || 0,
    },
    messages: getConversationMessagesDto(conv.id, db),
    busy: isConversationBusy(conv.id),
  });
});

/**
 * 重命名对话（不迁移工作目录）
 */
router.patch('/:id', (req, res) => {
  const db = getDb();
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!conv) {
    res.status(404).json({ error: '对话不存在' });
    return;
  }
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ error: '请输入对话标题' });
    return;
  }
  const cleanTitle = title.slice(0, 60);
  db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(
    cleanTitle,
    Date.now(),
    conv.id,
  );
  const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conv.id);
  res.json({ ok: true, conversation: formatConversationDto(updated) });
});

/**
 * 同一会话内切换模型（保持原助手绑定）
 */
router.put('/:id/model', (req, res) => {
  const db = getDb();
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!conv) {
    res.status(404).json({ error: '对话不存在' });
    return;
  }
  if (conv.source === 'siri' || !conv.agent_id || conv.read_only) {
    res.status(409).json({ error: '只读会话不能切换模型' });
    return;
  }
  if (isConversationBusy(conv.id) || getPendingToolCall(conv.id, db)) {
    res.status(409).json({ error: '请先完成当前对话轮次再切换模型' });
    return;
  }
  const providerId = String(req.body?.providerId || '').trim();
  const modelId = String(req.body?.modelId || '').trim();
  const modelRow = getModelWithProvider(providerId, modelId, db);
  if (!modelRow) {
    res.status(400).json({ error: '目标模型不可用' });
    return;
  }
  if (!modelRow.supports_vision && conversationHasImages(conv.id)) {
    res.status(400).json({ error: '此对话历史包含图片，请选择支持图片的模型' });
    return;
  }
  const hasEffort = 'reasoningEffort' in (req.body || {});
  const nextEffort = hasEffort ? normalizeReasoningEffort(req.body.reasoningEffort) : conv.reasoning_effort || '';
  db.prepare('UPDATE conversations SET provider_id = ?, model_id = ?, reasoning_effort = ?, updated_at = ? WHERE id = ?').run(
    providerId,
    modelId,
    nextEffort,
    Date.now(),
    conv.id,
  );
  const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conv.id);
  res.json({ ok: true, conversation: formatConversationDto(updated) });
});

/**
 * 单独切换当前会话的思考深度
 */
router.put('/:id/reasoning', (req, res) => {
  const db = getDb();
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!conv) {
    res.status(404).json({ error: '对话不存在' });
    return;
  }
  if (conv.source === 'siri' || !conv.agent_id || conv.read_only) {
    res.status(409).json({ error: '只读会话不能修改思考深度' });
    return;
  }
  const effort = normalizeReasoningEffort(req.body?.reasoningEffort);
  db.prepare('UPDATE conversations SET reasoning_effort = ?, updated_at = ? WHERE id = ?').run(
    effort,
    Date.now(),
    conv.id,
  );
  const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conv.id);
  res.json({ ok: true, conversation: formatConversationDto(updated) });
});

/**
 * 删除对话：先使索引与访问失效，再清理对应工作目录，不影响其他会话
 */
router.delete('/:id', (req, res) => {
  const db = getDb();
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
    .get(req.params.id);
  if (!conv) {
    res.status(404).json({ error: '对话不存在' });
    return;
  }
  stopConversationJob(conv.id);

  const now = Date.now();
  runTransaction((tx) => {
    if (!conv.project_id) tx.prepare('DELETE FROM workspace_nodes WHERE space=?').run(conv.id);
    tx.prepare('UPDATE workspace_files SET deleted_at = ? WHERE conversation_id = ?').run(now, conv.id);
    tx.prepare('UPDATE conversations SET deleted_at = ? WHERE id = ?').run(now, conv.id);
  }, db);

  let cleanupWarning = '';
  if (!conv.project_id) changes.emit('change', { space:conv.id, action:'removed' });
  try {
    if (!conv.project_id) removeConversationWorkspaceDir(conv.id);
  } catch {
    cleanupWarning = '对话记录已删除，工作目录清理失败，可稍后重试清理';
  }

  // 彻底删除已失效记录（保留删除状态防止快捷指令外部 ID 复用误撞）
  if (!cleanupWarning && conv.source === 'web') {
    db.prepare('DELETE FROM conversations WHERE id = ?').run(conv.id);
  }

  res.json({ ok: true, warning: cleanupWarning });
});

export default router;

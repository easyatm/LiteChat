import express from 'express';
import {
  clearUpstreamLogs,
  deleteUpstreamLog,
  getUpstreamLogById,
  listUpstreamLogs,
  setUpstreamLogMaxCount,
} from '../services/upstreamLogs.js';
import { requireSameOriginAndCsrf, requireWebAuth } from './middleware.js';

const router = express.Router();
router.use(requireWebAuth, requireSameOriginAndCsrf);

// 所有访问明细响应禁止缓存（含完整原始请求与响应）
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store, private');
  next();
});

/**
 * 分页查询上游 AI 访问明细列表
 */
router.get('/', (req, res) => {
  try {
    const result = listUpstreamLogs({
      purpose: String(req.query.purpose || '').trim(),
      status: String(req.query.status || '').trim(),
      q: String(req.query.q || '').trim(),
      limit: req.query.limit,
      beforeId: req.query.beforeId,
    });
    res.json(result);
  } catch {
    res.status(500).json({ error: '读取上游访问明细失败' });
  }
});

/**
 * 更新上游访问明细保留条数并立即裁剪旧记录
 */
router.put('/config', (req, res) => {
  try {
    const result = setUpstreamLogMaxCount(req.body?.maxCount);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err?.message || '保留条数配置无效' });
  }
});

/**
 * 获取单条访问明细完整原始请求与响应
 */
router.get('/:id', (req, res) => {
  const detail = getUpstreamLogById(req.params.id);
  if (!detail) {
    res.status(404).json({ error: '访问明细不存在' });
    return;
  }
  res.json({ log: detail });
});

/**
 * 删除单条访问明细
 */
router.delete('/:id', (req, res) => {
  const removed = deleteUpstreamLog(req.params.id);
  if (!removed) {
    res.status(404).json({ error: '访问明细不存在' });
    return;
  }
  res.json({ ok: true });
});

/**
 * 清空全部上游访问明细
 */
router.delete('/', (_req, res) => {
  try {
    const deleted = clearUpstreamLogs();
    res.json({ ok: true, deleted });
  } catch {
    res.status(500).json({ error: '清空访问明细失败' });
  }
});

export default router;

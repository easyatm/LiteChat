import fs from 'node:fs';
import express from 'express';
import multer from 'multer';
import { config } from '../config.js';
import {
  deleteDraftFile,
  getDraftFile,
  getWorkspaceFileById,
  queryWorkspaceFiles,
  saveDraftUpload,
} from '../services/files.js';
import { requireSameOriginAndCsrf, requireWebAuth } from './middleware.js';

const router = express.Router();
router.use(requireWebAuth, requireSameOriginAndCsrf);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxImageBytes,
    files: config.maxAttachmentsPerMessage,
  },
});

/**
 * 上传草稿附件（发送前暂存，不进入资料空间）
 */
router.post('/drafts', (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: '文件超出大小限制（图片 ≤ 10 MB，文本 ≤ 1 MB）' });
        return;
      }
      res.status(400).json({ error: '上传附件失败，请重试' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: '未收到文件内容' });
      return;
    }
    // 兼容 multer 对中文文件名的 latin1 编码
    let originalName = req.file.originalname || 'file';
    try {
      const decoded = Buffer.from(originalName, 'latin1').toString('utf8');
      if (decoded && !decoded.includes('\uFFFD')) {
        originalName = decoded;
      }
    } catch {
      // 保留原名
    }

    try {
      const saved = saveDraftUpload(req.file.buffer, originalName);
      if (!saved.ok) {
        res.status(400).json({ error: saved.error });
        return;
      }
      res.json({ ok: true, draft: saved.draft });
    } catch {
      res.status(500).json({ error: '保存附件失败' });
    }
  });
});

/**
 * 预览草稿附件
 */
router.get('/drafts/:id', (req, res) => {
  const found = getDraftFile(req.params.id);
  if (!found) {
    res.status(404).json({ error: '草稿附件不存在或已过期' });
    return;
  }
  const download = req.query.download === '1';
  res.set('Cache-Control', 'no-store, private');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Type', found.row.mime_type);
  if (download) {
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(found.row.original_name)}`);
  }
  fs.createReadStream(found.filePath).pipe(res);
});

/**
 * 删除草稿附件
 */
router.delete('/drafts/:id', (req, res) => {
  deleteDraftFile(req.params.id);
  res.json({ ok: true });
});

/**
 * 查询资料空间与对话文件
 * GET /api/files?conversation_id=...&origin=upload|output|tool&q=...&cursor=...
 */
router.get('/', (req, res) => {
  try {
    const result = queryWorkspaceFiles({
      conversationId: String(req.query.conversation_id || '').trim(),
      origin: String(req.query.origin || '').trim(),
      q: String(req.query.q || '').trim(),
      cursor: String(req.query.cursor || '').trim(),
      limit: req.query.limit,
    });
    res.json(result);
  } catch {
    res.status(500).json({ error: '读取文件列表失败' });
  }
});

/**
 * 按资源 ID 读取或下载受控文件（脚本 Token 无权限）
 */
router.get('/:id', (req, res) => {
  let found = null;
  try {
    found = getWorkspaceFileById(req.params.id, req.query.version);
  } catch {
    res.status(403).json({ error: '拒绝访问非法文件路径' });
    return;
  }
  if (!found) {
    res.status(404).json({ error: '文件不存在' });
    return;
  }

  const download = req.query.download === '1';
  res.set('Cache-Control', 'no-store, private');
  res.set('X-Content-Type-Options', 'nosniff');
  if (found.row.is_image) {
    res.set('Content-Type', found.row.mime_type);
  } else if (found.row.is_binary) {
    res.set('Content-Type', download ? found.row.mime_type : 'application/octet-stream');
  } else {
    // 非图片/非二进制统一按纯文本输出或附件下载，绝不让浏览器执行脚本内容
    res.set('Content-Type', download ? found.row.mime_type : 'text/plain; charset=utf-8');
  }
  if (download) {
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(found.row.original_name)}`);
  }
  fs.createReadStream(found.filePath).pipe(res);
});

export default router;

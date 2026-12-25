import express from 'express';
import { handleShortcutChat } from '../services/chat.js';
import { requireShortcutAuth } from './middleware.js';

const router = express.Router();

/**
 * Siri / 快捷指令纯文本对话接口
 * 契约：请求为 JSON（session_id / request_id / text），响应正文始终为 UTF-8 纯文本
 */
router.post('/chat', requireShortcutAuth, async (req, res) => {
  res.type('text/plain; charset=utf-8');
  res.set('Cache-Control', 'no-store, private');

  if (!req.is('application/json')) {
    res.status(400).send('请求格式必须为 JSON。');
    return;
  }

  const sessionId = req.body?.session_id;
  const requestId = req.body?.request_id;
  const text = req.body?.text;

  if (typeof sessionId !== 'string' || typeof text !== 'string') {
    res.status(400).send('请求缺少有效的 session_id 或 text 字段。');
    return;
  }
  if (requestId !== undefined && requestId !== null && typeof requestId !== 'string') {
    res.status(400).send('request_id 必须为字符串。');
    return;
  }

  try {
    const result = await handleShortcutChat({
      externalSessionId: sessionId,
      requestId: typeof requestId === 'string' ? requestId : '',
      text,
    });
    res.status(result.httpStatus).send(result.text);
  } catch {
    res.status(502).send('处理请求时发生异常，请稍后重试。');
  }
});

// 拦截其他方法，保证始终返回纯文本而非 HTML
router.all('/chat', (_req, res) => {
  res.status(405).type('text/plain; charset=utf-8').send('仅支持 POST 请求。');
});

export default router;

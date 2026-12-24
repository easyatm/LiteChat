import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import { config } from './config.js';
import { closeDb, initDb } from './db.js';
import authRoutes from './routes/auth.js';
import chatsRoutes from './routes/chats.js';
import filesRoutes from './routes/files.js';
import { attachAccessContext } from './routes/middleware.js';
import settingsRoutes from './routes/settings.js';
import shortcutRoutes from './routes/shortcut.js';
import { expirePendingToolCalls } from './services/chat.js';
import { cleanupExpiredDrafts } from './services/files.js';
import { mcpManager } from './services/mcp.js';
import { attachWebSocketServer, broadcastWebEvent } from './ws.js';

/**
 * 构建 Express 应用与共享 HTTP 服务器（支持测试动态绑定临时端口）
 */
export function createLiteChatServer({ dbPath = null } = {}) {
  initDb(dbPath);

  const app = express();
  // 禁用 Express 内置 trust proxy，避免误信 X-Forwarded-For 进行免登录判定
  app.set('trust proxy', false);
  app.disable('x-powered-by');

  app.use(cookieParser());
  app.use(express.json({ limit: config.maxJsonBytes }));
  app.use(attachAccessContext);

  // 处理 JSON 解析错误：脚本接口返回纯文本，其余返回 JSON
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      if (req.path === '/api/shortcut/chat') {
        res.status(400).type('text/plain; charset=utf-8').send('请求 JSON 格式无效。');
      } else {
        res.status(400).json({ error: '请求体 JSON 格式无效' });
      }
      return;
    }
    if (err && err.type === 'entity.too.large') {
      if (req.path === '/api/shortcut/chat') {
        res.status(400).type('text/plain; charset=utf-8').send('请求内容过大。');
      } else {
        res.status(413).json({ error: '请求内容过大' });
      }
      return;
    }
    next(err);
  });

  // 业务 API 路由
  app.use('/api/auth', authRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/chats', chatsRoutes);
  app.use('/api/files', filesRoutes);
  app.use('/api/shortcut', shortcutRoutes);

  // 未知 API 兜底（绝不回退 HTML）
  app.use('/api', (req, res) => {
    if (req.path.startsWith('/shortcut')) {
      res.status(404).type('text/plain; charset=utf-8').send('接口不存在。');
    } else {
      res.status(404).json({ error: '接口不存在' });
    }
  });

  // 静态托管构建后的 Vue 3 / PWA 前端（data/ 与 workspaces/ 绝不暴露）
  if (fs.existsSync(config.webDistDir)) {
    app.use(
      express.static(config.webDistDir, {
        index: 'index.html',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    // SPA 历史路由回退
    app.use((req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.sendFile(path.join(config.webDistDir, 'index.html'));
      } else {
        res.status(404).json({ error: '未找到资源' });
      }
    });
  } else {
    app.get('/', (_req, res) => {
      res
        .status(200)
        .type('text/plain; charset=utf-8')
        .send('LiteChat 后端已启动。请先运行 npm run build 构建前端页面。');
    });
  }

  const httpServer = http.createServer(app);
  const wsController = attachWebSocketServer(httpServer);

  // 定期清理过期草稿与过期/失权待确认工具调用
  const cleanupTimer = setInterval(() => {
    try {
      cleanupExpiredDrafts();
      const expired = expirePendingToolCalls();
      for (const item of expired) {
        broadcastWebEvent('tool.result', {
          conversationId: item.conversationId,
          toolCall: { id: item.id, state: item.state },
        });
      }
    } catch {
      // 定期任务异常不崩溃服务
    }
  }, 15_000);
  cleanupTimer.unref?.();

  async function shutdown() {
    clearInterval(cleanupTimer);
    wsController.close();
    mcpManager.disposeAll();
    // 主动关闭 keep-alive 连接，防止停止服务时挂起
    if (typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
    await new Promise((resolve) => {
      const forceTimer = setTimeout(resolve, 3000);
      forceTimer.unref?.();
      httpServer.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });
    closeDb();
  }

  return { app, httpServer, shutdown };
}

// 仅作为主入口直接启动时监听端口
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { httpServer, shutdown } = createLiteChatServer();
  httpServer.listen(config.port, config.host, () => {
    console.log(`LiteChat 服务已启动：http://${config.host}:${config.port}`);
  });

  const handleExit = () => {
    shutdown()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.on('SIGINT', handleExit);
  process.on('SIGTERM', handleExit);
}

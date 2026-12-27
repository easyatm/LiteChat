import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import cookieParser from 'cookie-parser';
import express from 'express';
import { config } from './config.js';
import { closeDb, initDb } from './db.js';
import { logger } from './logger.js';
import authRoutes from './routes/auth.js';
import chatsRoutes from './routes/chats.js';
import filesRoutes from './routes/files.js';
import { attachAccessContext } from './routes/middleware.js';
import settingsRoutes from './routes/settings.js';
import shortcutRoutes from './routes/shortcut.js';
import upstreamLogsRoutes from './routes/upstreamLogs.js';
import { expirePendingToolCalls } from './services/chat.js';
import { cleanupExpiredDrafts, migrateAttachments } from './services/files.js';
import { closeAllSpaceWatchers } from './services/workspaceWatcher.js';
import { closeUpstreamLogsDb, initUpstreamLogsDb } from './services/upstreamLogs.js';
import { migrateWorkspaceLayout } from './services/workspace.js';
import projectMcpRoutes from './routes/projectMcp.js';
import workspaceRoutes from './routes/workspaces.js';
import { mcpManager } from './services/mcp.js';
import { attachWebSocketServer, broadcastWebEvent } from './ws.js';

/**
 * 构建 Express 应用与共享 HTTP 服务器（支持测试动态绑定临时端口）
 */
export function createLiteChatServer({ dbPath = null, upstreamLogsDbPath = null } = {}) {
  initDb(dbPath);
  const resolvedLogsDbPath = upstreamLogsDbPath || (dbPath === ':memory:' ? ':memory:' : null);
  initUpstreamLogsDb(resolvedLogsDbPath);
  migrateAttachments();
  migrateWorkspaceLayout();

  const app = express();
  // 禁用 Express 内置 trust proxy，避免误信 X-Forwarded-For 进行免登录判定
  app.set('trust proxy', false);
  app.disable('x-powered-by');

  app.use(cookieParser());
  app.use(['/api/files/:id/content', '/api/workspaces', '/api/settings/agents/:id/template', '/mcp'], express.json({ limit: '15mb' }));
  app.use(express.json({ limit: config.maxJsonBytes }));
  app.use(attachAccessContext);

  // HTTP 访问日志（重点记录 /api/* 与异常状态，静态资源降级为 debug）
  app.use((req, res, next) => {
    const startAt = Date.now();
    res.on('finish', () => {
      const urlPath = String(req.originalUrl || req.url || '').split('?')[0];
      const isApi = urlPath.startsWith('/api/') || urlPath.startsWith('/mcp/');
      const isErr = res.statusCode >= 400;
      const meta = {
        ip: req.accessInfo?.clientIp || 'unknown',
        lan: req.accessInfo?.trustedLan ? 'yes' : 'no',
        ms: Date.now() - startAt,
      };
      if (isErr) {
        logger.warn('HTTP', `${req.method} ${urlPath} ${res.statusCode}`, meta);
      } else if (isApi) {
        logger.info('HTTP', `${req.method} ${urlPath} ${res.statusCode}`, meta);
      } else {
        logger.debug('HTTP', `${req.method} ${urlPath} ${res.statusCode}`, meta);
      }
    });
    next();
  });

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

  // 项目独立 MCP Server 公开端点（免网页登录、免内网判定、免 CSRF，置于 SPA 回退之前）
  app.use('/mcp', projectMcpRoutes);

  // 业务 API 路由
  app.use('/api/auth', authRoutes);
  app.use('/api/settings/upstream-logs', upstreamLogsRoutes);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/chats', chatsRoutes);
  app.use('/api/files', filesRoutes);
  app.use('/api/shortcut', shortcutRoutes);
  app.use('/api', workspaceRoutes);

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
      const draftsRemoved = cleanupExpiredDrafts();
      const expired = expirePendingToolCalls();
      if (draftsRemoved > 0) {
        logger.info('CLEANUP', '已清理过期草稿附件', { count: draftsRemoved });
      }
      if (expired.length > 0) {
        logger.info('CLEANUP', '已使过期或失权的工具确认失效', { count: expired.length });
      }
      for (const item of expired) {
        broadcastWebEvent('tool.result', {
          conversationId: item.conversationId,
          toolCall: { id: item.id, state: item.state },
        });
      }
    } catch (err) {
      logger.warn('CLEANUP', '定期清理任务异常', { err: err?.message });
    }
  }, 15_000);
  cleanupTimer.unref?.();

  async function shutdown() {
    clearInterval(cleanupTimer);
    closeAllSpaceWatchers();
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
    closeUpstreamLogsDb();
    closeDb();
  }

  return { app, httpServer, shutdown };
}

// 仅作为主入口直接启动时监听端口
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const { httpServer, shutdown } = createLiteChatServer();
  httpServer.listen(config.port, config.host, () => {
    logger.info('SERVER', `LiteChat 服务已启动`, {
      url: `http://${config.host}:${config.port}`,
      dataDir: config.dataDir,
      logLevel: process.env.LITECHAT_LOG_LEVEL || 'info',
    });
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('PROCESS', '未处理的 Promise 拒绝', {
      err: reason instanceof Error ? reason.message : String(reason),
    });
  });
  process.on('uncaughtException', (err) => {
    logger.error('PROCESS', '未捕获的异常', { err: err?.message || String(err) });
  });

  const handleExit = (signal) => {
    logger.info('SERVER', '正在停止服务', { signal });
    shutdown()
      .then(() => {
        logger.info('SERVER', '服务已安全退出');
        process.exit(0);
      })
      .catch((err) => {
        logger.error('SERVER', '退出过程中发生异常', { err: err?.message });
        process.exit(1);
      });
  };
  process.on('SIGINT', () => handleExit('SIGINT'));
  process.on('SIGTERM', () => handleExit('SIGTERM'));
}

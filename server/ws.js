import { changes } from './services/workspace.js';
import { projectMcpEvents } from './services/projectMcp.js';
import { unwatchSpaceDisk, watchSpaceDisk } from './services/workspaceWatcher.js';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { getDb, writeAuditLog } from './db.js';
import { logger } from './logger.js';
import { evaluateAccess, isHostAllowed, isOriginAllowed } from './security/access.js';
import { hashToken } from './security/auth.js';
import {
  formatConversationDto,
  getConversationMessagesDto,
  handleWebChatRegenerate,
  handleWebChatSend,
  handleWebToolConfirm,
  isConversationBusy,
  stopConversationJob,
} from './services/chat.js';

// WebSocket 实时事件通道：升级前独立执行来源判定与认证，按会话ID广播状态

const clients = new Set(); // Set<{ ws, sessionTokenHash, trustedLan }>

function parseCookieHeader(header) {
  const result = {};
  if (!header || typeof header !== 'string') return result;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function verifyWebSocketSession(req, accessInfo) {
  if (accessInfo.trustedLan) {
    return { ok: true, trustedLan: true, sessionTokenHash: '' };
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const rawToken = cookies[config.sessionCookieName];
  if (!rawToken) return { ok: false };
  const tokenHash = hashToken(rawToken);
  const row = getDb()
    .prepare(
      `SELECT token_hash FROM auth_sessions
       WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    )
    .get(tokenHash, Date.now());
  if (!row) return { ok: false };
  return { ok: true, trustedLan: false, sessionTokenHash: tokenHash };
}

function sendJson(ws, event, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ event, data: payload }));
  }
}

/**
 * 向所有已认证网页连接广播事件（多标签页同步）
 */
export function broadcastWebEvent(event, payload) {
  const raw = JSON.stringify({ event, data: payload });
  for (const client of clients) {
    if (client.ws.readyState === client.ws.OPEN) {
      client.ws.send(raw);
    }
  }
}

/**
 * 撤销指定会话或全部外部登录会话对应的 WebSocket 连接（改密/退出时调用）
 */
export function disconnectAuthSessions(tokenHash = null) {
  for (const client of [...clients]) {
    if (client.trustedLan) continue;
    if (!tokenHash || client.sessionTokenHash === tokenHash) {
      try {
        client.ws.close(4001, '会话已失效，请重新登录');
      } catch {
        // 忽略关闭异常
      }
      clients.delete(client);
    }
  }
}

/**
 * 将 WebSocket 挂载到共享 HTTP 服务器（同端口 /ws）
 */
export function attachWebSocketServer(httpServer) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxWsMessageBytes,
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    // 限制总连接数
    if (clients.size >= config.maxWsConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    const accessInfo = evaluateAccess(req);
    // 校验允许的 Host 和 Origin，防止跨站 WebSocket 劫持
    if (!isHostAllowed(req.headers) || !isOriginAllowed(req, accessInfo)) {
      writeAuditLog({
        eventType: 'ws_upgrade',
        entry: 'web',
        sourceIp: accessInfo.clientIp,
        result: 'denied',
        detail: 'host_or_origin_invalid',
      });
      logger.warn('WS', '握手拒绝（Host 或 Origin 不合法）', { ip: accessInfo.clientIp });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const auth = verifyWebSocketSession(req, accessInfo);
    if (!auth.ok) {
      writeAuditLog({
        eventType: 'ws_upgrade',
        entry: 'web',
        sourceIp: accessInfo.clientIp,
        result: 'denied',
        detail: accessInfo.reason,
      });
      logger.warn('WS', '握手未认证', { ip: accessInfo.clientIp, reason: accessInfo.reason });
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, auth, accessInfo);
    });
  });

  wss.on('connection', (ws, _req, auth, accessInfo) => {
    const client = {
      ws,
      trustedLan: auth.trustedLan,
      sessionTokenHash: auth.sessionTokenHash,
      alive: true,
    };
    clients.add(client);
    const onChange = payload => {
      if (client.space === payload.space) sendJson(ws, 'workspace.changed', payload);
    };
    const onMcpLog = payload => {
      if (client.space === payload.projectId) sendJson(ws, 'project.mcp.log', payload);
    };
    const onMcpCleared = payload => {
      if (client.space === payload.projectId) sendJson(ws, 'project.mcp.cleared', payload);
    };
    changes.on('change', onChange);
    projectMcpEvents.on('log', onMcpLog);
    projectMcpEvents.on('cleared', onMcpCleared);
    ws.once('close', () => {
      changes.off('change', onChange);
      projectMcpEvents.off('log', onMcpLog);
      projectMcpEvents.off('cleared', onMcpCleared);
      if (client.space) {
        unwatchSpaceDisk(client.space);
        client.space = '';
      }
    });
    logger.info('WS', '连接已建立', {
      ip: accessInfo.clientIp,
      lan: auth.trustedLan ? 'yes' : 'no',
      online: clients.size,
    });

    ws.on('pong', () => {
      client.alive = true;
    });

    sendJson(ws, 'ws.ready', {
      trustedLan: auth.trustedLan,
      remoteReason: accessInfo.reason,
    });

    ws.on('message', async (rawBuf) => {
      // 每次关键操作前复核外部会话仍有效
      if (!client.trustedLan) {
        const stillValid = getDb()
          .prepare(
            `SELECT 1 FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
          )
          .get(client.sessionTokenHash, Date.now());
        if (!stillValid) {
          ws.close(4001, '会话已过期');
          return;
        }
      }

      let msg;
      try {
        msg = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        sendJson(ws, 'chat.error', { error: '无效的消息格式' });
        return;
      }

      const event = msg?.event;
      const data = msg?.data || {};
      const emitToAll = (evt, payload) => broadcastWebEvent(evt, payload);

      try {
        if (event === 'workspace.watch') {
          const nextSpace = String(data.space || '');
          if (client.space !== nextSpace) {
            if (client.space) unwatchSpaceDisk(client.space);
            client.space = nextSpace;
            if (client.space) watchSpaceDisk(client.space);
          }
        } else if (event === 'chat.send') {
          await handleWebChatSend({
            projectId: data.projectId || '',
            references: data.references || [],
            directory: data.directory || '',
            templateVersion: data.templateVersion || '',
            conversationId: data.conversationId || '',
            agentId: data.agentId || '',
            providerId: data.providerId || '',
            modelId: data.modelId || '',
            reasoningEffort: typeof data.reasoningEffort === 'string' ? data.reasoningEffort : undefined,
            text: data.text || '',
            draftIds: data.draftIds || [],
            emit: emitToAll,
          });
        } else if (event === 'chat.regenerate') {
          await handleWebChatRegenerate({
            conversationId: data.conversationId || '',
            emit: emitToAll,
          });
        } else if (event === 'chat.stop') {
          const stopped = stopConversationJob(data.conversationId || '');
          if (!stopped && data.conversationId) {
            sendJson(ws, 'chat.stopped', {
              conversationId: data.conversationId,
              alreadyIdle: true,
            });
          }
        } else if (event === 'tool.confirm') {
          await handleWebToolConfirm({
            conversationId: data.conversationId || '',
            toolCallId: data.toolCallId || '',
            approve: Boolean(data.approve),
            emit: emitToAll,
          });
        } else if (event === 'chat.resume') {
          const convId = String(data.conversationId || '');
          if (!convId) {
            sendJson(ws, 'chat.sync', { conversation: null, messages: [], busy: false });
            return;
          }
          const conv = getDb()
            .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
            .get(convId);
          if (!conv) {
            sendJson(ws, 'chat.sync', { conversation: null, messages: [], busy: false });
            return;
          }
          sendJson(ws, 'chat.sync', {
            conversation: formatConversationDto(conv),
            messages: getConversationMessagesDto(convId),
            busy: isConversationBusy(convId),
          });
        } else {
          sendJson(ws, 'chat.error', { error: `未知的事件类型：${String(event || '')}` });
        }
      } catch (err) {
        logger.warn('WS', '处理事件失败', { event, convId: data.conversationId || '', err: err?.message });
        sendJson(ws, 'chat.error', {
          conversationId: data.conversationId || '',
          error: err?.message || '操作失败',
        });
      }
    });

    ws.on('close', (code) => {
      clients.delete(client);
      logger.info('WS', '连接已关闭', {
        ip: accessInfo.clientIp,
        code,
        online: clients.size,
      });
    });
    ws.on('error', (err) => {
      clients.delete(client);
      logger.warn('WS', '连接异常', { ip: accessInfo.clientIp, err: err?.message });
    });
  });

  // 心跳保活（清理僵尸连接）
  const heartbeat = setInterval(() => {
    for (const client of [...clients]) {
      if (!client.alive) {
        try {
          client.ws.terminate();
        } catch {
          // 忽略
        }
        clients.delete(client);
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        clients.delete(client);
      }
    }
  }, 30_000);
  heartbeat.unref?.();

  return {
    wss,
    close: () => {
      clearInterval(heartbeat);
      for (const client of [...clients]) {
        try {
          client.ws.close(1001, '服务正在重启');
        } catch {
          // 忽略
        }
        clients.delete(client);
      }
      try {
        wss.close();
      } catch {
        // 忽略
      }
    },
  };
}

import express from 'express';
import { logger } from '../logger.js';
import {
  appendProjectMcpLog,
  findActiveProjectMcpByToken,
  verifyProjectMcpKey,
} from '../services/projectMcp.js';
import { executeSpaceWorkspaceTool, workspaceToolsForPermission } from '../services/workspaceTools.js';

// 项目独立 MCP Server 公开端点（Streamable HTTP / JSON-RPC 2.0）
// 路径：/mcp/:token（免网页登录、免内网判定、免 CSRF；访问密钥为可选）
const router = express.Router();

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, Accept');
  res.setHeader('Cache-Control', 'no-store, private');
}

function clientIpOf(req) {
  const xri = String(req.headers['x-real-ip'] || '').trim();
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xri || xff || req.socket?.remoteAddress || 'unknown';
}

function rpcOk(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcErr(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

async function handleSingleRpc(msg, mcpRow, req, signal) {
  const hasId = msg !== null && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = hasId ? msg.id : null;
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcErr(id, -32600, 'Invalid Request');
  }

  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  // 通知类消息无需响应体
  if (!hasId || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion
      ? params.protocolVersion
      : '2025-03-26';
    return rpcOk(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: `LiteChat-${mcpRow.project_name}`,
        version: '1.0.0',
      },
    });
  }

  if (method === 'ping') {
    return rpcOk(id, {});
  }

  if (method === 'tools/list') {
    const tools = workspaceToolsForPermission(mcpRow.project_permission).map((tool) => ({
      name: tool.tool_name,
      description: tool.description,
      inputSchema: JSON.parse(tool.input_schema_json),
    }));
    return rpcOk(id, { tools });
  }

  if (method === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (!toolName) {
      return rpcErr(id, -32602, 'Missing tool name');
    }

    const startedAt = Date.now();
    const result = await executeSpaceWorkspaceTool(
      mcpRow.project_id,
      mcpRow.project_permission,
      toolName,
      args,
      { actor: 'MCP' },
      signal,
    );
    const durationMs = Date.now() - startedAt;

    appendProjectMcpLog({
      projectId: mcpRow.project_id,
      method: 'tools/call',
      toolName,
      args,
      resultText: result.text || '',
      isError: Boolean(result.isError),
      status: result.isError ? 'error' : 'ok',
      httpStatus: 200,
      durationMs,
      clientIp: clientIpOf(req),
      userAgent: req.headers['user-agent'] || '',
      rpcId: id,
    });

    const content = [{ type: 'text', text: result.text || '' }];
    if (result.imageUrl && typeof result.imageUrl === 'string') {
      const m = result.imageUrl.match(/^data:([^;]+);base64,(.+)$/);
      if (m) {
        content.push({ type: 'image', mimeType: m[1], data: m[2] });
      }
    }
    return rpcOk(id, {
      content,
      isError: Boolean(result.isError),
    });
  }

  return rpcErr(id, -32601, `Method not found: ${method}`);
}

router.use((req, res, next) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

router.all('/:token', async (req, res) => {
  const token = req.params.token;
  const mcpRow = findActiveProjectMcpByToken(token);
  if (!mcpRow || !mcpRow.enabled) {
    res.status(404).json(rpcErr(null, -32004, 'MCP 服务不存在或未启用'));
    return;
  }

  if (!verifyProjectMcpKey(mcpRow, req)) {
    appendProjectMcpLog({
      projectId: mcpRow.project_id,
      method: req.method === 'POST' ? String(req.body?.method || 'auth') : req.method,
      toolName: req.method === 'POST' && req.body?.method === 'tools/call' ? String(req.body?.params?.name || '') : '',
      args: {},
      resultText: '访问密钥缺失或无效，已拒绝请求',
      isError: true,
      status: 'denied',
      httpStatus: 401,
      durationMs: 0,
      clientIp: clientIpOf(req),
      userAgent: req.headers['user-agent'] || '',
      rpcId: req.body?.id ?? '',
    });
    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json(rpcErr(req.body?.id ?? null, -32001, 'Unauthorized: invalid or missing access key'));
    return;
  }

  // 无状态 Streamable HTTP：仅支持 POST JSON-RPC
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json(rpcErr(null, -32600, 'Method Not Allowed: use POST for MCP JSON-RPC requests'));
    return;
  }

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);

  try {
    const body = req.body;
    if (Array.isArray(body)) {
      if (!body.length) {
        res.status(400).json(rpcErr(null, -32600, 'Invalid Request: empty batch'));
        return;
      }
      const responses = [];
      for (const item of body) {
        const out = await handleSingleRpc(item, mcpRow, req, controller.signal);
        if (out !== null) responses.push(out);
      }
      if (!responses.length) {
        res.status(202).end();
        return;
      }
      res.status(200).json(responses);
      return;
    }

    const out = await handleSingleRpc(body, mcpRow, req, controller.signal);
    if (out === null) {
      res.status(202).end();
      return;
    }
    res.status(200).json(out);
  } catch (err) {
    logger.warn('PROJECT_MCP', '处理 MCP 请求失败', { projectId: mcpRow.project_id, err: err?.message });
    res.status(500).json(rpcErr(req.body?.id ?? null, -32603, err?.message || 'Internal error'));
  } finally {
    res.off('close', onClose);
  }
});

export default router;

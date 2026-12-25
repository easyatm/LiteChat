import { spawn } from 'node:child_process';
import Ajv from 'ajv';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { decryptSecret } from '../security/auth.js';
import { normalizeMcpEndpoint } from './urlHelper.js';

// MCP 客户端管理器：支持本机 stdio 受管子进程与远程 Streamable HTTP
// 严格隔离环境变量、不拼接 shell、限制执行时间与输出大小

const ajv = new Ajv({ allErrors: true, strict: false });

// 安全的最小基础环境变量（不继承无关密钥）
const safeEnvKeys = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG', 'NODE_ENV'];

function buildIsolatedEnv(extraEnvText) {
  const env = {};
  for (const k of safeEnvKeys) {
    if (process.env[k] !== undefined) {
      env[k] = process.env[k];
    }
  }
  if (extraEnvText) {
    for (const line of String(extraEnvText).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        env[key] = val;
      }
    }
  }
  return env;
}

/**
 * 解析 stdio 启动参数数组（每行一个独立参数）
 */
export function parseStdioArgs(argsJson) {
  if (!argsJson) return [];
  if (Array.isArray(argsJson)) return argsJson.map(String);
  try {
    const parsed = JSON.parse(argsJson);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * 封装单次 stdio MCP 子进程会话（JSON-RPC 2.0 按换行分隔）
 */
class StdioMcpClient {
  constructor(service) {
    this.service = service;
    this.proc = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.initialized = false;
  }

  async ensureStarted() {
    if (this.proc && !this.proc.killed && this.initialized) return;
    this.close();

    const args = parseStdioArgs(this.service.args_json);
    const extraEnv = this.service.env_enc ? decryptSecret(this.service.env_enc) : '';
    const env = buildIsolatedEnv(extraEnv);

    // 严格以独立参数启动子进程，绝不开启 shell: true
    logger.info('MCP', '启动 stdio 子进程', { service: this.service.name || this.service.id, cmd: this.service.cmd });
    this.proc = spawn(this.service.cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env,
      windowsHide: true,
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.handleData(chunk));
    this.proc.stderr.on('data', () => {
      // 忽略或未来记录脱敏摘要，不将 stderr 直接返回前端
    });
    this.proc.on('exit', (code, signal) => {
      logger.info('MCP', 'stdio 子进程已退出', {
        service: this.service.name || this.service.id,
        code,
        signal,
      });
      this.failAllPending(new Error('MCP 子进程已退出'));
      this.proc = null;
      this.initialized = false;
    });
    this.proc.on('error', (err) => {
      logger.error('MCP', 'stdio 子进程错误', {
        service: this.service.name || this.service.id,
        err: err.message,
      });
      this.failAllPending(new Error(`无法启动 MCP 子进程：${err.message}`));
      this.proc = null;
      this.initialized = false;
    });

    await this.request(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'LiteChat', version: '1.0.0' },
      },
      config.mcpConnectTimeoutMs,
    );
    this.notify('notifications/initialized', {});
    this.initialized = true;
  }

  handleData(chunk) {
    this.buffer += chunk;
    // 保护缓冲上限，避免恶意输出撑爆内存
    if (this.buffer.length > 4 * 1024 * 1024) {
      this.close();
      return;
    }
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || 'MCP 服务返回错误'));
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  }

  failAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  notify(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  request(method, params, timeoutMs = config.mcpToolTimeoutMs, signal = null) {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin.writable) {
        reject(new Error('MCP 子进程未就绪'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时（${method}）`));
      }, timeoutMs);

      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('工具调用已取消'));
      };
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new Error('工具调用已取消'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (val) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async listTools() {
    await this.ensureStarted();
    const res = await this.request('tools/list', {}, config.mcpConnectTimeoutMs);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args, signal) {
    await this.ensureStarted();
    return this.request('tools/call', { name, arguments: args }, config.mcpToolTimeoutMs, signal);
  }

  close() {
    this.initialized = false;
    this.failAllPending(new Error('MCP 连接已关闭'));
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM');
      } catch {
        // 忽略退出异常
      }
      this.proc = null;
    }
  }
}

/**
 * 远程 Streamable HTTP MCP 请求（同时支持 JSON 与 SSE 响应）
 */
async function httpMcpRpc(service, method, params, { timeoutMs, signal, sessionId = '' } = {}) {
  const endpoint = normalizeMcpEndpoint(service.endpoint);
  if (!endpoint) {
    throw new Error('MCP 端点地址无效');
  }
  const auth = service.auth_enc ? decryptSecret(service.auth_enc) : '';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (auth) {
    headers.Authorization = auth.startsWith('Bearer ') || auth.includes(' ') ? auth : `Bearer ${auth}`;
  }
  if (sessionId) {
    headers['Mcp-Session-Id'] = sessionId;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || config.mcpToolTimeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error('工具调用已取消');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const id = Math.floor(Math.random() * 1_000_000) + 1;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`MCP 远程服务返回 HTTP ${res.status}`);
    }
    const nextSessionId = res.headers.get('mcp-session-id') || sessionId;
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const raw = await res.text();
    let payload = null;
    if (contentType.includes('text/event-stream')) {
      // 从 SSE 块中提取匹配 id 或最后一个 JSON-RPC 响应
      for (const block of raw.split(/\r?\n\r?\n/)) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart());
        if (!dataLines.length) continue;
        try {
          const parsed = JSON.parse(dataLines.join('\n'));
          if (parsed && (parsed.id === id || parsed.result !== undefined || parsed.error !== undefined)) {
            payload = parsed;
          }
        } catch {
          // 跳过无关帧
        }
      }
    } else {
      payload = JSON.parse(raw);
    }
    if (!payload) {
      throw new Error('MCP 远程服务返回内容无法解析');
    }
    if (payload.error) {
      throw new Error(payload.error.message || 'MCP 工具执行失败');
    }
    return { result: payload.result, sessionId: nextSessionId };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(signal?.aborted ? '工具调用已取消' : 'MCP 远程请求超时');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

class McpManager {
  constructor() {
    this.stdioClients = new Map(); // serviceId -> StdioMcpClient
  }

  getStdioClient(service) {
    const existing = this.stdioClients.get(service.id);
    if (existing) {
      existing.service = service;
      return existing;
    }
    const client = new StdioMcpClient(service);
    this.stdioClients.set(service.id, client);
    return client;
  }

  /**
   * 释放并关闭指定服务的受管进程（停用、重配、删除时调用）
   */
  disposeService(serviceId) {
    const client = this.stdioClients.get(serviceId);
    if (client) {
      client.close();
      this.stdioClients.delete(serviceId);
    }
  }

  /**
   * 服务退出时清理所有 stdio 子进程
   */
  disposeAll() {
    for (const id of [...this.stdioClients.keys()]) {
      this.disposeService(id);
    }
  }

  /**
   * 测试连接并返回协议信息
   */
  async testConnection(service) {
    if (service.kind === 'stdio') {
      const client = this.getStdioClient(service);
      await client.ensureStarted();
      return { ok: true, kind: 'stdio', message: '本机 stdio 子进程连接成功' };
    }
    await httpMcpRpc(
      service,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'LiteChat', version: '1.0.0' },
      },
      { timeoutMs: config.mcpConnectTimeoutMs },
    );
    return { ok: true, kind: 'http', message: '远程 Streamable HTTP 连接成功' };
  }

  /**
   * 发现工具列表
   */
  async discoverTools(service) {
    if (service.kind === 'stdio') {
      const client = this.getStdioClient(service);
      return client.listTools();
    }
    const init = await httpMcpRpc(
      service,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'LiteChat', version: '1.0.0' },
      },
      { timeoutMs: config.mcpConnectTimeoutMs },
    );
    const listed = await httpMcpRpc(
      service,
      'tools/list',
      {},
      { timeoutMs: config.mcpConnectTimeoutMs, sessionId: init.sessionId },
    );
    return Array.isArray(listed.result?.tools) ? listed.result.tools : [];
  }

  /**
   * 使用临时草稿配置测试连接（stdio 测试完毕后立即关闭子进程，避免泄漏）
   */
  async testTemporary(service) {
    if (service.kind === 'stdio') {
      const client = new StdioMcpClient(service);
      try {
        await client.ensureStarted();
        return { ok: true, kind: 'stdio', message: '本机 stdio 子进程连接成功' };
      } finally {
        client.close();
      }
    }
    await httpMcpRpc(
      service,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'LiteChat', version: '1.0.0' },
      },
      { timeoutMs: config.mcpConnectTimeoutMs },
    );
    return { ok: true, kind: 'http', message: '远程 Streamable HTTP 连接成功' };
  }

  /**
   * 使用临时草稿配置探测工具列表（stdio 探测完毕后立即关闭子进程）
   */
  async discoverTemporary(service) {
    if (service.kind === 'stdio') {
      const client = new StdioMcpClient(service);
      try {
        return await client.listTools();
      } finally {
        client.close();
      }
    }
    const init = await httpMcpRpc(
      service,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'LiteChat', version: '1.0.0' },
      },
      { timeoutMs: config.mcpConnectTimeoutMs },
    );
    const listed = await httpMcpRpc(
      service,
      'tools/list',
      {},
      { timeoutMs: config.mcpConnectTimeoutMs, sessionId: init.sessionId },
    );
    return Array.isArray(listed.result?.tools) ? listed.result.tools : [];
  }

  /**
   * 校验工具输入参数是否符合 JSON Schema
   */
  validateArgs(inputSchemaJson, args) {
    let schema = null;
    try {
      schema = typeof inputSchemaJson === 'string' ? JSON.parse(inputSchemaJson) : inputSchemaJson;
    } catch {
      schema = null;
    }
    if (!schema || typeof schema !== 'object' || Object.keys(schema).length === 0) {
      return { ok: true };
    }
    try {
      const validate = ajv.compile(schema);
      const valid = validate(args ?? {});
      if (!valid) {
        const msg = (validate.errors || [])
          .map((e) => `${e.instancePath || '参数'} ${e.message}`)
          .join('；');
        return { ok: false, error: msg || '参数校验失败' };
      }
      return { ok: true };
    } catch {
      return { ok: true };
    }
  }

  /**
   * 执行单个已授权的 MCP 工具，并限制结果大小
   */
  async executeTool(service, toolName, args, signal) {
    const startAt = Date.now();
    logger.info('MCP', '调用工具', { service: service.name || service.id, tool: toolName, kind: service.kind });
    let res;
    try {
      if (service.kind === 'stdio') {
        const client = this.getStdioClient(service);
        res = await client.callTool(toolName, args, signal);
      } else {
        const init = await httpMcpRpc(
          service,
          'initialize',
          {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'LiteChat', version: '1.0.0' },
          },
          { timeoutMs: config.mcpConnectTimeoutMs, signal },
        );
        const called = await httpMcpRpc(
          service,
          'tools/call',
          { name: toolName, arguments: args },
          { timeoutMs: config.mcpToolTimeoutMs, signal, sessionId: init.sessionId },
        );
        res = called.result;
      }
    } catch (err) {
      logger.warn('MCP', '工具调用失败', {
        service: service.name || service.id,
        tool: toolName,
        ms: Date.now() - startAt,
        err: err?.message,
      });
      throw err;
    }

    // 提取可序列化纯文本内容（并严格限制最大字节数）
    const parts = [];
    if (Array.isArray(res?.content)) {
      for (const item of res.content) {
        if (item?.type === 'text' && typeof item.text === 'string') {
          parts.push(item.text);
        } else if (item) {
          parts.push(JSON.stringify(item));
        }
      }
    } else if (res !== undefined) {
      parts.push(typeof res === 'string' ? res : JSON.stringify(res));
    }

    let text = parts.join('\n') || '（工具无文本返回）';
    const maxBytes = config.maxToolResultBytes;
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      text = `${Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')}\n…（结果已截断，超过上限）`;
    }

    logger.info('MCP', '工具调用完成', {
      service: service.name || service.id,
      tool: toolName,
      ms: Date.now() - startAt,
      isError: Boolean(res?.isError),
      bytes: Buffer.byteLength(text, 'utf8'),
    });

    return {
      isError: Boolean(res?.isError),
      text,
    };
  }
}

export const mcpManager = new McpManager();

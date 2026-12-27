import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import { getSetting, setSetting } from '../db.js';
import { logger } from '../logger.js';

// 上游 AI 访问明细独立数据库（与主库 litechat.sqlite 隔离）

const MAX_COUNT_SETTING_KEY = 'upstream_log_max_count';

const schemaSql = `
CREATE TABLE IF NOT EXISTS upstream_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  duration_ms INTEGER,
  purpose TEXT NOT NULL DEFAULT 'chat',
  entry TEXT NOT NULL DEFAULT 'web',
  conversation_id TEXT NOT NULL DEFAULT '',
  message_id TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL DEFAULT '',
  provider_name TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  stream INTEGER NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT 'POST',
  url TEXT NOT NULL DEFAULT '',
  http_status INTEGER,
  status TEXT NOT NULL DEFAULT 'completed',
  error_text TEXT NOT NULL DEFAULT '',
  response_id TEXT NOT NULL DEFAULT '',
  usage_json TEXT,
  req_headers_json TEXT NOT NULL DEFAULT '{}',
  req_body_text TEXT NOT NULL DEFAULT '',
  res_headers_json TEXT NOT NULL DEFAULT '{}',
  res_body_text TEXT NOT NULL DEFAULT '',
  res_summary_json TEXT,
  req_size INTEGER NOT NULL DEFAULT 0,
  res_size INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_upstream_logs_created_at
  ON upstream_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_upstream_logs_purpose
  ON upstream_logs(purpose, id DESC);
`;

let logsDbInstance = null;

/**
 * 打开并初始化独立的上游访问明细数据库
 */
export function initUpstreamLogsDb(customPath = null) {
  if (logsDbInstance && !customPath) return logsDbInstance;
  if (logsDbInstance && customPath) {
    closeUpstreamLogsDb();
  }
  const targetPath = customPath || config.upstreamLogsDbPath;
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(schemaSql);
  // 服务重启时将遗留的请求中记录标记为已中止，避免永久停留在 pending 状态
  db.prepare(`UPDATE upstream_logs SET status = 'aborted', error_text = '服务重启中断' WHERE status = 'pending'`).run();
  logsDbInstance = db;
  return db;
}

export function getUpstreamLogsDb() {
  if (!logsDbInstance) {
    return initUpstreamLogsDb();
  }
  return logsDbInstance;
}

export function closeUpstreamLogsDb() {
  if (logsDbInstance) {
    try {
      logsDbInstance.close();
    } catch {
      // 忽略关闭异常
    }
    logsDbInstance = null;
  }
}

/**
 * 将 Headers 或普通对象转换为可序列化的普通对象（保留原始值）
 */
export function headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) {
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * 读取保留条数配置（默认 200，0 表示关闭记录）
 */
export function getUpstreamLogMaxCount() {
  const raw = getSetting(MAX_COUNT_SETTING_KEY, '');
  if (raw === '') return config.upstreamLogDefaultMaxCount;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return config.upstreamLogDefaultMaxCount;
  return Math.min(config.upstreamLogMaxAllowedCount, n);
}

/**
 * 更新保留条数配置并立即裁剪超出上限的历史记录
 */
export function setUpstreamLogMaxCount(rawValue) {
  const n = Number.parseInt(String(rawValue ?? ''), 10);
  if (!Number.isFinite(n) || n < 0 || n > config.upstreamLogMaxAllowedCount) {
    throw new Error(`保留条数必须是 0 至 ${config.upstreamLogMaxAllowedCount} 之间的整数`);
  }
  setSetting(MAX_COUNT_SETTING_KEY, String(n));
  const pruned = pruneUpstreamLogs(n);
  return { maxCount: n, pruned };
}

/**
 * 按最新 ID 裁剪旧记录，确保总数不超过上限
 */
export function pruneUpstreamLogs(maxCount = getUpstreamLogMaxCount()) {
  const db = getUpstreamLogsDb();
  if (maxCount <= 0) {
    const res = db.prepare('DELETE FROM upstream_logs').run();
    return Number(res.changes || 0);
  }
  const res = db
    .prepare(
      `DELETE FROM upstream_logs
       WHERE id NOT IN (SELECT id FROM upstream_logs ORDER BY created_at DESC, id DESC LIMIT ?)`,
    )
    .run(maxCount);
  return Number(res.changes || 0);
}

/**
 * 在发起上游请求时立即创建一条 pending 明细记录（供设置页实时查看尚未返回的请求）
 */
export function createPendingUpstreamLog(entry) {
  try {
    const maxCount = getUpstreamLogMaxCount();
    if (maxCount <= 0) return null;

    const db = getUpstreamLogsDb();
    const reqBodyText = typeof entry.reqBodyText === 'string' ? entry.reqBodyText : '';
    const reqHeadersJson = JSON.stringify(headersToObject(entry.reqHeaders));

    const result = db
      .prepare(
        `INSERT INTO upstream_logs(
          created_at, duration_ms, purpose, entry, conversation_id, message_id,
          provider_id, provider_name, model_id, stream, method, url,
          http_status, status, error_text, response_id, usage_json,
          req_headers_json, req_body_text, res_headers_json, res_body_text,
          res_summary_json, req_size, res_size
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', '', '', NULL, ?, ?, '{}', '', NULL, ?, 0)`,
      )
      .run(
        entry.createdAt || Date.now(),
        String(entry.purpose || 'chat'),
        String(entry.entry || 'web'),
        String(entry.conversationId || ''),
        String(entry.messageId || ''),
        String(entry.providerId || ''),
        String(entry.providerName || ''),
        String(entry.modelId || ''),
        entry.stream ? 1 : 0,
        String(entry.method || 'POST').toUpperCase(),
        String(entry.url || ''),
        reqHeadersJson,
        reqBodyText,
        Buffer.byteLength(reqBodyText, 'utf8'),
      );

    pruneUpstreamLogs(maxCount);
    return Number(result.lastInsertRowid);
  } catch (err) {
    logger.warn('UPSTREAM_LOG', '创建请求中上游明细失败', { err: err?.message });
    return null;
  }
}

/**
 * 更新已有上游访问明细（用于响应头到达、请求完成、超时、中止或异常）
 */
export function updateUpstreamLog(id, patch) {
  if (!id) return false;
  try {
    const db = getUpstreamLogsDb();
    const sets = [];
    const params = [];

    if (patch.durationMs !== undefined) {
      sets.push('duration_ms = ?');
      params.push(Number.isFinite(patch.durationMs) ? Math.round(patch.durationMs) : null);
    }
    if (patch.httpStatus !== undefined) {
      sets.push('http_status = ?');
      params.push(Number.isFinite(patch.httpStatus) ? patch.httpStatus : null);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(String(patch.status || 'completed'));
    }
    if (patch.errorText !== undefined) {
      sets.push('error_text = ?');
      params.push(String(patch.errorText || ''));
    }
    if (patch.responseId !== undefined) {
      sets.push('response_id = ?');
      params.push(String(patch.responseId || ''));
    }
    if (patch.usage !== undefined) {
      sets.push('usage_json = ?');
      params.push(patch.usage ? JSON.stringify(patch.usage) : null);
    }
    if (patch.resHeaders !== undefined) {
      sets.push('res_headers_json = ?');
      params.push(JSON.stringify(headersToObject(patch.resHeaders)));
    }
    if (patch.resBodyText !== undefined) {
      const bodyStr = typeof patch.resBodyText === 'string' ? patch.resBodyText : '';
      sets.push('res_body_text = ?', 'res_size = ?');
      params.push(bodyStr, Buffer.byteLength(bodyStr, 'utf8'));
    }
    if (patch.resSummary !== undefined) {
      sets.push('res_summary_json = ?');
      params.push(patch.resSummary ? JSON.stringify(patch.resSummary) : null);
    }
    if (!sets.length) return false;
    params.push(id);
    const res = db.prepare(`UPDATE upstream_logs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    return Number(res.changes || 0) > 0;
  } catch (err) {
    logger.warn('UPSTREAM_LOG', '更新上游访问明细失败', { err: err?.message });
    return false;
  }
}

/**
 * 写入一条完整的上游 API 访问明细（保留原始请求与响应，失败不影响主流程）
 */
export function recordUpstreamLog(entry) {
  try {
    const maxCount = getUpstreamLogMaxCount();
    if (maxCount <= 0) return null;

    const db = getUpstreamLogsDb();
    const reqBodyText = typeof entry.reqBodyText === 'string' ? entry.reqBodyText : '';
    const resBodyText = typeof entry.resBodyText === 'string' ? entry.resBodyText : '';
    const reqHeadersJson = JSON.stringify(headersToObject(entry.reqHeaders));
    const resHeadersJson = JSON.stringify(headersToObject(entry.resHeaders));
    const usageJson = entry.usage ? JSON.stringify(entry.usage) : null;
    const resSummaryJson = entry.resSummary ? JSON.stringify(entry.resSummary) : null;

    const result = db
      .prepare(
        `INSERT INTO upstream_logs(
          created_at, duration_ms, purpose, entry, conversation_id, message_id,
          provider_id, provider_name, model_id, stream, method, url,
          http_status, status, error_text, response_id, usage_json,
          req_headers_json, req_body_text, res_headers_json, res_body_text,
          res_summary_json, req_size, res_size
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.createdAt || Date.now(),
        Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : null,
        String(entry.purpose || 'chat'),
        String(entry.entry || 'web'),
        String(entry.conversationId || ''),
        String(entry.messageId || ''),
        String(entry.providerId || ''),
        String(entry.providerName || ''),
        String(entry.modelId || ''),
        entry.stream ? 1 : 0,
        String(entry.method || 'POST').toUpperCase(),
        String(entry.url || ''),
        Number.isFinite(entry.httpStatus) ? entry.httpStatus : null,
        String(entry.status || 'completed'),
        String(entry.errorText || ''),
        String(entry.responseId || ''),
        usageJson,
        reqHeadersJson,
        reqBodyText,
        resHeadersJson,
        resBodyText,
        resSummaryJson,
        Buffer.byteLength(reqBodyText, 'utf8'),
        Buffer.byteLength(resBodyText, 'utf8'),
      );

    pruneUpstreamLogs(maxCount);
    return Number(result.lastInsertRowid);
  } catch (err) {
    logger.warn('UPSTREAM_LOG', '写入上游访问明细失败', { err: err?.message });
    return null;
  }
}

function safeJsonParse(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 分页查询明细列表（不含大体积请求/响应正文）
 */
export function listUpstreamLogs({ purpose = '', status = '', q = '', limit = 50, beforeId = 0 } = {}) {
  const db = getUpstreamLogsDb();
  const safeLimit = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 50));
  const where = [];
  const params = [];

  if (purpose && ['chat', 'aux', 'models'].includes(purpose)) {
    where.push('purpose = ?');
    params.push(purpose);
  }
  if (status && ['pending', 'completed', 'incomplete', 'failed', 'timeout', 'aborted', 'error'].includes(status)) {
    where.push('status = ?');
    params.push(status);
  }
  const keyword = String(q || '').trim().toLowerCase();
  if (keyword) {
    where.push('(lower(model_id) LIKE ? OR lower(url) LIKE ? OR lower(provider_name) LIKE ? OR lower(error_text) LIKE ? OR lower(response_id) LIKE ?)');
    const like = `%${keyword}%`;
    params.push(like, like, like, like, like);
  }
  const cursor = Number.parseInt(beforeId, 10);
  if (Number.isFinite(cursor) && cursor > 0) {
    const cursorRow = db.prepare('SELECT id, created_at FROM upstream_logs WHERE id = ?').get(cursor);
    if (cursorRow) {
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      params.push(cursorRow.created_at, cursorRow.created_at, cursorRow.id);
    } else {
      where.push('id < ?');
      params.push(cursor);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, created_at, duration_ms, purpose, entry, conversation_id, message_id,
              provider_id, provider_name, model_id, stream, method, url, http_status,
              status, error_text, response_id, usage_json, req_size, res_size
       FROM upstream_logs
       ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(...params, safeLimit + 1);

  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
  const total = db.prepare('SELECT COUNT(*) AS cnt FROM upstream_logs').get().cnt;

  return {
    logs: pageRows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      durationMs: r.duration_ms,
      purpose: r.purpose,
      entry: r.entry,
      conversationId: r.conversation_id,
      messageId: r.message_id,
      providerId: r.provider_id,
      providerName: r.provider_name,
      modelId: r.model_id,
      stream: Boolean(r.stream),
      method: r.method,
      url: r.url,
      httpStatus: r.http_status,
      status: r.status,
      errorText: r.error_text,
      responseId: r.response_id,
      usage: safeJsonParse(r.usage_json, null),
      reqSize: r.req_size,
      resSize: r.res_size,
    })),
    hasMore,
    nextBeforeId: hasMore && pageRows.length ? pageRows.at(-1).id : null,
    total,
    maxCount: getUpstreamLogMaxCount(),
    maxAllowedCount: config.upstreamLogMaxAllowedCount,
  };
}

/**
 * 获取单条明细完整原始数据
 */
export function getUpstreamLogById(id) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isFinite(numericId) || numericId <= 0) return null;
  const row = getUpstreamLogsDb().prepare('SELECT * FROM upstream_logs WHERE id = ?').get(numericId);
  if (!row) return null;
  return {
    id: row.id,
    createdAt: row.created_at,
    durationMs: row.duration_ms,
    purpose: row.purpose,
    entry: row.entry,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    modelId: row.model_id,
    stream: Boolean(row.stream),
    method: row.method,
    url: row.url,
    httpStatus: row.http_status,
    status: row.status,
    errorText: row.error_text,
    responseId: row.response_id,
    usage: safeJsonParse(row.usage_json, null),
    reqHeaders: safeJsonParse(row.req_headers_json, {}),
    reqBodyText: row.req_body_text,
    resHeaders: safeJsonParse(row.res_headers_json, {}),
    resBodyText: row.res_body_text,
    resSummary: safeJsonParse(row.res_summary_json, null),
    reqSize: row.req_size,
    resSize: row.res_size,
  };
}

export function deleteUpstreamLog(id) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isFinite(numericId) || numericId <= 0) return false;
  const res = getUpstreamLogsDb().prepare('DELETE FROM upstream_logs WHERE id = ?').run(numericId);
  return Number(res.changes || 0) > 0;
}

export function clearUpstreamLogs() {
  const res = getUpstreamLogsDb().prepare('DELETE FROM upstream_logs').run();
  return Number(res.changes || 0);
}

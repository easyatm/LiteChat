import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { getDb } from '../db.js';
import { decryptSecret, encryptSecret, hashToken, safeEqualHex } from '../security/auth.js';
import { workspaceToolsForPermission } from './workspaceTools.js';

export const projectMcpEvents = new EventEmitter();
const MAX_LOGS_PER_PROJECT = 500;
const MAX_LOG_TEXT_CHARS = 64 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function truncate(text, max = MAX_LOG_TEXT_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n...[内容已截断，总长 ${s.length} 字符]`;
}

function getProjectRow(projectId) {
  return getDb().prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
}

export function ensureProjectMcpRow(projectId) {
  const db = getDb();
  let row = db.prepare('SELECT * FROM project_mcp_servers WHERE project_id = ?').get(projectId);
  if (!row) {
    const now = Date.now();
    db.prepare(
      `INSERT INTO project_mcp_servers(project_id, enabled, token, key_hash, key_enc, created_at, updated_at)
       VALUES (?, 0, ?, '', '', ?, ?)`,
    ).run(projectId, projectId, now, now);
    row = db.prepare('SELECT * FROM project_mcp_servers WHERE project_id = ?').get(projectId);
  }
  return row;
}

export function buildProjectMcpUrl(req, token) {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader === 'https' || req.socket?.encrypted ? 'https' : 'http';
  const host = req.get('host') || '127.0.0.1';
  return `${proto}://${host}/mcp/${token}`;
}

export function formatProjectMcpDto(row, req, projectPermission = 'write') {
  const tools = workspaceToolsForPermission(projectPermission).map((tool) => ({
    name: tool.tool_name,
    description: tool.description,
    write: Boolean(tool.write),
    inputSchema: JSON.parse(tool.input_schema_json),
  }));
  const key = row.key_enc ? decryptSecret(row.key_enc) : '';
  const token = row.project_id;
  return {
    projectId: row.project_id,
    enabled: Boolean(row.enabled),
    token,
    path: `/mcp/${token}`,
    url: req ? buildProjectMcpUrl(req, token) : `/mcp/${token}`,
    hasKey: Boolean(row.key_hash),
    key,
    permission: projectPermission,
    tools,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getProjectMcpConfig(projectId, req = null) {
  const project = getProjectRow(projectId);
  if (!project) return null;
  const row = ensureProjectMcpRow(projectId);
  return formatProjectMcpDto(row, req, project.permission);
}

export function updateProjectMcpConfig(projectId, patch = {}, req = null) {
  const project = getProjectRow(projectId);
  if (!project) return null;
  const current = ensureProjectMcpRow(projectId);
  const enabled = patch.enabled === undefined ? current.enabled : (patch.enabled ? 1 : 0);

  let keyHash = current.key_hash;
  let keyEnc = current.key_enc;
  if (typeof patch.accessKey === 'string') {
    const trimmed = patch.accessKey.trim();
    if (!trimmed) {
      keyHash = '';
      keyEnc = '';
    } else {
      if (trimmed.length > 512) {
        throw Object.assign(new Error('访问密钥长度不能超过 512 个字符'), { status: 400 });
      }
      keyHash = hashToken(trimmed);
      keyEnc = encryptSecret(trimmed);
    }
  }

  const now = Date.now();
  getDb()
    .prepare(
      `UPDATE project_mcp_servers
       SET enabled = ?, token = ?, key_hash = ?, key_enc = ?, updated_at = ?
       WHERE project_id = ?`,
    )
    .run(enabled, projectId, keyHash, keyEnc, now, projectId);

  const updated = getDb().prepare('SELECT * FROM project_mcp_servers WHERE project_id = ?').get(projectId);
  return formatProjectMcpDto(updated, req, project.permission);
}

export function findActiveProjectMcpByToken(token) {
  if (!UUID_RE.test(String(token || ''))) return null;
  const row = getDb()
    .prepare(
      `SELECT m.*, p.name AS project_name, p.permission AS project_permission
       FROM project_mcp_servers m
       JOIN projects p ON p.id = m.project_id
       WHERE m.project_id = ?`,
    )
    .get(token);
  return row || null;
}

export function verifyProjectMcpKey(configRow, req) {
  if (!configRow?.key_hash) return true;
  const authHeader = String(req.headers.authorization || '').trim();
  let provided = '';
  if (/^bearer\s+/i.test(authHeader)) {
    provided = authHeader.replace(/^bearer\s+/i, '').trim();
  } else if (typeof req.headers['x-api-key'] === 'string') {
    provided = req.headers['x-api-key'].trim();
  }
  if (!provided) return false;
  return safeEqualHex(hashToken(provided), configRow.key_hash);
}

function formatLogRow(row, includeFull = true) {
  return {
    id: row.id,
    projectId: row.project_id,
    method: row.method,
    toolName: row.tool_name,
    argsJson: includeFull ? row.args_json : (row.args_json.length > 300 ? row.args_json.slice(0, 300) : row.args_json),
    resultText: includeFull ? row.result_text : (row.result_text.length > 240 ? row.result_text.slice(0, 240) : row.result_text),
    isError: Boolean(row.is_error),
    status: row.status,
    httpStatus: row.http_status,
    durationMs: row.duration_ms,
    clientIp: row.client_ip,
    userAgent: row.user_agent,
    rpcId: row.rpc_id,
    createdAt: row.created_at,
  };
}

export function appendProjectMcpLog({
  projectId,
  method = 'tools/call',
  toolName = '',
  args = {},
  resultText = '',
  isError = false,
  status = 'ok',
  httpStatus = 200,
  durationMs = 0,
  clientIp = '',
  userAgent = '',
  rpcId = '',
}) {
  const db = getDb();
  const id = randomUUID();
  const createdAt = Date.now();
  const argsJson = truncate(typeof args === 'string' ? args : JSON.stringify(args ?? {}, null, 2));
  const safeResult = truncate(resultText);

  db.prepare(
    `INSERT INTO project_mcp_logs(
       id, project_id, method, tool_name, args_json, result_text,
       is_error, status, http_status, duration_ms, client_ip, user_agent, rpc_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    projectId,
    String(method || ''),
    String(toolName || ''),
    argsJson,
    safeResult,
    isError ? 1 : 0,
    status,
    httpStatus,
    Math.max(0, Math.round(Number(durationMs) || 0)),
    String(clientIp || '').slice(0, 128),
    String(userAgent || '').slice(0, 300),
    String(rpcId ?? '').slice(0, 80),
    createdAt,
  );

  // 仅保留最近 N 条日志，防止数据库无限增长
  db.prepare(
    `DELETE FROM project_mcp_logs
     WHERE project_id = ? AND id NOT IN (
       SELECT id FROM project_mcp_logs
       WHERE project_id = ?
       ORDER BY created_at DESC
       LIMIT ?
     )`,
  ).run(projectId, projectId, MAX_LOGS_PER_PROJECT);

  const row = db.prepare('SELECT * FROM project_mcp_logs WHERE id = ?').get(id);
  const log = formatLogRow(row, true);
  projectMcpEvents.emit('log', { projectId, log });
  return log;
}

export function listProjectMcpLogs(projectId, { limit = 50, before = null, tool = '' } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const conditions = ['project_id = ?'];
  const params = [projectId];
  if (before && Number.isFinite(Number(before))) {
    conditions.push('created_at < ?');
    params.push(Number(before));
  }
  if (tool) {
    conditions.push('tool_name = ?');
    params.push(tool);
  }
  params.push(safeLimit);
  const rows = getDb()
    .prepare(
      `SELECT * FROM project_mcp_logs
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(...params);
  return rows.map((row) => formatLogRow(row, false));
}

export function getProjectMcpLogDetail(projectId, logId) {
  const row = getDb()
    .prepare('SELECT * FROM project_mcp_logs WHERE project_id = ? AND id = ?')
    .get(projectId, logId);
  return row ? formatLogRow(row, true) : null;
}

export function clearProjectMcpLogs(projectId) {
  const result = getDb().prepare('DELETE FROM project_mcp_logs WHERE project_id = ?').run(projectId);
  projectMcpEvents.emit('cleared', { projectId });
  return result.changes;
}

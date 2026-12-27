import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

let dbInstance = null;

const schemaSql = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_enc TEXT NOT NULL DEFAULT '',
  has_key INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  supports_vision INTEGER NOT NULL DEFAULT 0,
  supports_tools INTEGER NOT NULL DEFAULT 0,
  supports_reasoning INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(provider_id, model_id),
  FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'bot',
  prompt TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL DEFAULT '',
  web_policy TEXT NOT NULL DEFAULT 'manual' CHECK (web_policy IN ('manual', 'auto')),
  siri_policy TEXT NOT NULL DEFAULT 'manual' CHECK (siri_policy IN ('manual', 'auto')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('http', 'stdio')),
  endpoint TEXT NOT NULL DEFAULT '',
  auth_enc TEXT NOT NULL DEFAULT '',
  has_auth INTEGER NOT NULL DEFAULT 0,
  cmd TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '[]',
  env_enc TEXT NOT NULL DEFAULT '',
  has_env INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_tools (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  input_schema_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE(service_id, tool_name),
  FOREIGN KEY (service_id) REFERENCES mcp_services(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS agent_tools (
  agent_id TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  PRIMARY KEY (agent_id, tool_id),
  FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE,
  FOREIGN KEY (tool_id) REFERENCES mcp_tools(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('web', 'siri')),
  external_session_id TEXT UNIQUE,
  title TEXT NOT NULL,
  agent_id TEXT,
  agent_name_snapshot TEXT NOT NULL,
  agent_icon_snapshot TEXT NOT NULL DEFAULT 'bot',
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL DEFAULT '',
  read_only INTEGER NOT NULL DEFAULT 0,
  workspace_ready INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversations_source_updated
  ON conversations(source, deleted_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, permission TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_mcp_servers (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  token TEXT UNIQUE NOT NULL,
  key_hash TEXT NOT NULL DEFAULT '',
  key_enc TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_mcp_logs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  tool_name TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '{}',
  result_text TEXT NOT NULL DEFAULT '',
  is_error INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',
  http_status INTEGER NOT NULL DEFAULT 200,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  client_ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  rpc_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_mcp_logs_project
  ON project_mcp_logs(project_id, created_at DESC);
CREATE TABLE IF NOT EXISTS workspace_nodes (
  id TEXT PRIMARY KEY, space TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
  version TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_node_path ON workspace_nodes(space,path) WHERE deleted=0;
CREATE TABLE IF NOT EXISTS workspace_versions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, node TEXT NOT NULL REFERENCES workspace_nodes(id) ON DELETE CASCADE,
  path TEXT NOT NULL, storage_key TEXT, size INTEGER NOT NULL, mime TEXT NOT NULL,
  action TEXT NOT NULL, actor TEXT NOT NULL, created INTEGER NOT NULL, conversation TEXT, message TEXT,
  call_id TEXT, source_version TEXT, digest TEXT
);
CREATE INDEX IF NOT EXISTS idx_node_history ON workspace_versions(node,seq DESC);
CREATE TABLE IF NOT EXISTS workspace_templates (
  agent TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE, version TEXT NOT NULL, entries TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  version INTEGER NOT NULL DEFAULT 1,
  is_active INTEGER NOT NULL DEFAULT 1,
  content_text TEXT NOT NULL DEFAULT '',
  model_label_snapshot TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'completed',
  status_text TEXT NOT NULL DEFAULT '',
  usage_json TEXT,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_turn
  ON messages(conversation_id, turn_index, version);

CREATE TABLE IF NOT EXISTS response_items (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  item_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_response_items_conv
  ON response_items(conversation_id, turn_index, seq);

CREATE TABLE IF NOT EXISTS usage_records (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  request_key TEXT NOT NULL UNIQUE,
  raw_usage_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_usage_records_msg
  ON usage_records(message_id, version);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  turn_index INTEGER NOT NULL,
  call_id TEXT NOT NULL,
  text_offset INTEGER,
  service_id TEXT,
  service_name_snapshot TEXT NOT NULL,
  tool_id TEXT,
  tool_name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  args_json TEXT NOT NULL DEFAULT '{}',
  entry TEXT NOT NULL CHECK (entry IN ('web', 'siri')),
  policy TEXT NOT NULL CHECK (policy IN ('manual', 'auto')),
  state TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT '',
  prompt_text TEXT NOT NULL DEFAULT '',
  user_answer_text TEXT NOT NULL DEFAULT '',
  result_text TEXT NOT NULL DEFAULT '',
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tool_calls_conv_state
  ON tool_calls(conversation_id, state);

CREATE TABLE IF NOT EXISTS draft_uploads (
  id TEXT PRIMARY KEY,
  storage_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  is_image INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_files (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('upload', 'output', 'tool')),
  original_name TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  is_image INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_workspace_files_conv
  ON workspace_files(conversation_id, deleted_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workspace_files_origin
  ON workspace_files(origin, deleted_at, created_at DESC);

CREATE TABLE IF NOT EXISTS shortcut_requests (
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'error')),
  response_text TEXT NOT NULL DEFAULT '',
  http_status INTEGER NOT NULL DEFAULT 200,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, request_id)
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  source_ip TEXT NOT NULL DEFAULT '',
  is_https INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  entry TEXT NOT NULL,
  source_ip TEXT NOT NULL,
  result TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created
  ON audit_logs(created_at DESC);
`;

/**
 * 打开并初始化 SQLite 数据库
 */
export function initDb(customPath = null) {
  if (dbInstance && !customPath) return dbInstance;
  const targetPath = customPath || config.dbPath;
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  if (targetPath !== ':memory:' && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_files'").get()
    && !db.prepare('PRAGMA table_info(workspace_files)').all().some(column => column.name === 'node_id')) {
    const backupDir = fs.mkdtempSync(path.join(path.dirname(targetPath), 'before-workspace-'));
    try {
      db.prepare('VACUUM INTO ?').run(path.join(backupDir, 'database.sqlite'));
      for (const row of db.prepare(`SELECT f.conversation_id,f.storage_key,f.size_bytes FROM workspace_files f
        JOIN conversations c ON c.id=f.conversation_id WHERE f.deleted_at IS NULL AND c.deleted_at IS NULL`).all()) {
        if (!/^[\w-]+$/.test(row.conversation_id) || !/^(uploads|outputs|tools)\/[\w-]+\.[\w]+$/.test(row.storage_key)) throw new Error('旧附件路径异常，已停止迁移');
        const source = path.join(config.workspacesDir, row.conversation_id, row.storage_key);
        if (!fs.existsSync(source)) continue;
        if (fs.realpathSync(source) !== path.join(fs.realpathSync(config.workspacesDir), row.conversation_id, row.storage_key)) throw new Error('旧附件路径异常，已停止迁移');
        const target = path.join(backupDir, 'workspaces', row.conversation_id, row.storage_key);
        fs.mkdirSync(path.dirname(target), { recursive:true });
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        if (!fs.readFileSync(source).equals(fs.readFileSync(target))) throw new Error('旧附件备份校验失败，已停止迁移');
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }
  db.exec(schemaSql);

  migrateSchema(db);
  recoverInterruptedState(db);
  dbInstance = db;
  return db;
}

/**
 * 兼容旧库的安全列迁移（幂等）
 */
function migrateSchema(db) {
  const ensureColumn = (table, column, defSql) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${defSql}`);
    }
  };
  // 模型思考深度能力标记（默认开启以便直接选用，实际不选则不传 reasoning 字段）
  ensureColumn('models', 'supports_reasoning', 'INTEGER NOT NULL DEFAULT 1');
  // 助手与会话默认思考深度
  ensureColumn('agents', 'reasoning_effort', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('conversations', 'reasoning_effort', "TEXT NOT NULL DEFAULT ''");
  // MCP 工具级启用状态（默认不禁用）
  ensureColumn('mcp_tools', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
  // 助手消息 AI 处理耗时（毫秒）
  ensureColumn('messages', 'duration_ms', 'INTEGER');
  // 工具在助手正文中的插入位置，旧记录从结构化输出恢复
  ensureColumn('tool_calls', 'text_offset', 'INTEGER');
  ensureColumn('agents', 'workspace_permission', "TEXT NOT NULL DEFAULT 'off'");
  ensureColumn('conversations', 'project_id', 'TEXT REFERENCES projects(id)');
  ensureColumn('projects', 'description', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('workspace_files', 'node_id', 'TEXT');
  ensureColumn('workspace_files', 'file_version', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_project_chats ON conversations(project_id,deleted_at)');
}

/**
 * 获取当前数据库连接
 */
export function getDb() {
  if (!dbInstance) {
    return initDb();
  }
  return dbInstance;
}

/**
 * 关闭数据库连接（用于优雅退出与测试隔离）
 */
export function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // 忽略关闭时的异常
    }
    dbInstance = null;
  }
}

/**
 * 在同步事务中执行逻辑（确保原子性，且不在事务中等待网络/MCP）
 */
export function runTransaction(fn, db = getDb()) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 忽略回滚失败
    }
    throw err;
  }
}

/**
 * 服务重启后恢复中断状态：
 * - 运行中的回复标记为不完整
 * - 执行中无法确认结果的外部工具调用标记为 unknown（绝不当成未执行，不自动重放）
 * - 已过期的待确认调用标记为 expired
 * - 进行中的快捷指令请求标记为中断错误
 */
function recoverInterruptedState(db) {
  const now = Date.now();
  db.prepare(
    `UPDATE messages SET status = 'incomplete', status_text = '服务重启导致回复中断', updated_at = ?
     WHERE status = 'running'`,
  ).run(now);

  db.prepare(
    `UPDATE tool_calls SET state = 'unknown', result_text = '服务在工具执行期间中断，无法核实外部操作结果', updated_at = ?
     WHERE state = 'executing'`,
  ).run(now);

  db.prepare(
    `UPDATE tool_calls SET state = 'expired', result_text = '确认已过期，未执行操作', updated_at = ?
     WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
  ).run(now, now);

  db.prepare(
    `UPDATE shortcut_requests SET status = 'error', http_status = 502, response_text = '服务已重启，上次请求结果不确定，请核实后重试。', updated_at = ?
     WHERE status = 'processing'`,
  ).run(now);
}

/**
 * 读写设置键值
 */
export function getSetting(key, fallback = '', db = getDb()) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value, db = getDb()) {
  db.prepare(
    `INSERT INTO settings(key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, String(value ?? ''));
}

export function deleteSetting(key, db = getDb()) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

/**
 * 写入安全审计记录（仅记录时间、来源和结果，不含敏感内容）
 */
export function writeAuditLog({ eventType, entry = 'web', sourceIp = 'unknown', result, detail = '' }) {
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_logs(event_type, entry, source_ip, result, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(eventType, entry, sourceIp, result, detail.slice(0, 200), Date.now());
  } catch {
    // 审计写入失败不阻断主流程
  }
}

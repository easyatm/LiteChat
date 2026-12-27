import { byId, importTemplate } from './workspace.js';
import { executeWorkspaceTool, workspaceTools } from './workspaceTools.js';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getDb, getSetting, runTransaction } from '../db.js';
import {
  archiveDraftsToConversation,
  formatFileDto,
  readWorkspaceFileForModel,
} from './files.js';
import { mcpManager } from './mcp.js';
import { callResponsesApi, normalizeReasoningEffort } from './upstream.js';
import { aggregateUsageRecords } from './usage.js';

// 核心会话调度器：网页与 Siri 快捷指令共用同一套模型调用、工具执行、用量汇总与持久化逻辑

// 活跃生成任务：conversationId -> { controller, messageId, stopped }
const activeJobs = new Map();
const webConfirmationPrompt = '请核对以下工具操作并确认是否执行。';

function genId(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

/**
 * 为 MCP 工具生成安全的 Responses function 名称，防止多服务同名冲突
 */
export function buildFunctionToolName(serviceId, toolName) {
  const hash = crypto.createHash('sha256').update(`${serviceId}:${toolName}`).digest('hex').slice(0, 8);
  const safe = String(toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40) || 'tool';
  return `mcp_${hash}_${safe}`;
}

/**
 * 获取模型及其所属上游（按上游标识 + 模型 ID 区分同名模型）
 */
export function getModelWithProvider(providerId, modelId, db = getDb()) {
  if (!providerId || !modelId) return null;
  const row = db
    .prepare(
      `SELECT m.*, p.name AS provider_name, p.base_url, p.api_key_enc, p.has_key
       FROM models m
       JOIN providers p ON p.id = m.provider_id
       WHERE m.provider_id = ? AND m.model_id = ?`,
    )
    .get(providerId, modelId);
  return row || null;
}

/**
 * 获取指定助手当前已授权且所属服务已启用的 MCP 工具列表
 */
export function getAuthorizedToolsForAgent(agentId, db = getDb()) {
  if (!agentId) return [];
  const rows = db
    .prepare(
      `SELECT t.id AS tool_id, t.service_id, t.tool_name, t.description, t.input_schema_json,
              s.name AS service_name, s.kind, s.endpoint, s.auth_enc, s.cmd, s.args_json, s.env_enc, s.enabled
       FROM agent_tools at
       JOIN mcp_tools t ON t.id = at.tool_id
       JOIN mcp_services s ON s.id = t.service_id
       WHERE at.agent_id = ? AND s.enabled = 1 AND t.enabled = 1
       ORDER BY s.name ASC, t.tool_name ASC`,
    )
    .all(agentId);

  return rows.map((r) => ({
    ...r,
    functionName: buildFunctionToolName(r.service_id, r.tool_name),
  }));
}

/**
 * 将已授权 MCP 工具转换为 OpenAI Responses API function 工具定义
 */
function toResponsesTools(authTools) {
  const toolMap = new Map();
  const defs = authTools.map((t) => {
    toolMap.set(t.functionName, t);
    let parameters = { type: 'object', properties: {} };
    try {
      const parsed = JSON.parse(t.input_schema_json || '{}');
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
        parameters = parsed;
      }
    } catch {
      // 使用默认空对象 schema
    }
    return {
      type: 'function',
      name: t.functionName,
      description: `${t.service_name} · ${t.tool_name}${t.description ? `：${t.description}` : ''}`,
      parameters,
    };
  });
  return { defs, toolMap };
}

/**
 * 获取某个会话的格式化消息列表（含附件、工具调用、用量快照）
 */
export function getConversationMessagesDto(conversationId, db = getDb()) {
  const messages = db
    .prepare(
      `SELECT * FROM messages
       WHERE conversation_id = ? AND is_active = 1
       ORDER BY turn_index ASC, created_at ASC`,
    )
    .all(conversationId);

  const files = db
    .prepare(
      `SELECT * FROM workspace_files
       WHERE conversation_id = ? AND deleted_at IS NULL
       ORDER BY created_at ASC`,
    )
    .all(conversationId);
  const filesByMsg = new Map();
  for (const f of files) {
    if (!filesByMsg.has(f.message_id)) filesByMsg.set(f.message_id, []);
    filesByMsg.get(f.message_id).push(formatFileDto(f));
  }

  const calls = db
    .prepare(
      `SELECT * FROM tool_calls
       WHERE conversation_id = ?
       ORDER BY turn_index ASC, created_at ASC, rowid ASC`,
    )
    .all(conversationId);
  const callsByMsg = new Map();
  for (const c of calls) {
    if (!callsByMsg.has(c.message_id)) callsByMsg.set(c.message_id, []);
    callsByMsg.get(c.message_id).push(formatToolCallDto(c));
  }

  if (calls.some((c) => c.text_offset == null)) {
    restoreToolOffsets(db, conversationId, messages, callsByMsg);
  }

  return messages.map((m) => ({
    id: m.id,
    conversationId: m.conversation_id,
    turnIndex: m.turn_index,
    role: m.role,
    version: m.version,
    text: m.content_text,
    modelLabel: m.model_label_snapshot,
    status: m.status,
    statusText: m.status_text,
    usage: m.usage_json ? safeJsonParse(m.usage_json, null) : null,
    durationMs: typeof m.duration_ms === 'number' ? m.duration_ms : null,
    files: filesByMsg.get(m.id) || [],
    toolCalls: callsByMsg.get(m.id) || [],
    createdAt: m.created_at,
    updatedAt: m.updated_at,
  }));
}

// 旧会话没有偏移量，按输出项顺序匹配实际保存的正文，跳过推理、输入和工具结果。
function restoreToolOffsets(db, conversationId, messages, callsByMsg) {
  const legacy = new Map();
  for (const msg of messages) {
    const calls = callsByMsg.get(msg.id)?.filter((tc) => tc.textOffset == null);
    if (calls?.length) legacy.set(msg.id, { calls, text: msg.content_text, offset: 0 });
  }
  const items = db.prepare(`
    SELECT ri.message_id, ri.payload_json FROM response_items ri
    JOIN messages m ON m.id = ri.message_id AND m.version = ri.version
    WHERE ri.conversation_id = ? AND m.role = 'assistant' AND m.is_active = 1
      AND ri.item_type IN ('message', 'function_call')
    ORDER BY ri.turn_index, ri.seq`);
  for (const row of items.all(conversationId)) {
    const msg = legacy.get(row.message_id);
    if (!msg) continue;
    const item = safeJsonParse(row.payload_json, null);
    if (item?.type === 'function_call') {
      const tc = msg.calls.find((c) => c.textOffset == null && c.callId === (item.call_id || item.id));
      if (tc) {
        const isPrompt = tc.policy === 'manual' && (tc.entry === 'siri' || msg.text === webConfirmationPrompt);
        tc.textOffset = isPrompt ? msg.text.length : msg.offset;
      }
    } else if (Array.isArray(item?.content)) {
      for (const part of item.content) {
        if (part?.type !== 'output_text' || !part.text) continue;
        const start = msg.text.indexOf(part.text, msg.offset);
        if (start >= 0) msg.offset = start + part.text.length;
      }
    }
  }
}

export function formatConversationDto(c) {
  return {
    id: c.id,
    source: c.source,
    externalSessionId: c.external_session_id || null,
    title: c.title,
    agentId: c.agent_id || null,
    projectId: c.project_id || '',
    agentName: c.agent_name_snapshot,
    agentIcon: c.agent_icon_snapshot || 'bot',
    providerId: c.provider_id,
    modelId: c.model_id,
    reasoningEffort: c.reasoning_effort || '',
    readOnly: Boolean(c.read_only) || c.source === 'siri' || !c.agent_id,
    agentDeleted: !c.agent_id,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

export function formatToolCallDto(c) {
  let argsObj = {};
  try {
    argsObj = JSON.parse(c.args_json || '{}');
  } catch {
    argsObj = {};
  }
  return {
    id: c.id,
    conversationId: c.conversation_id,
    messageId: c.message_id,
    callId: c.call_id,
    textOffset: c.text_offset,
    serviceId: c.service_id,
    serviceName: c.service_name_snapshot,
    toolId: c.tool_id,
    toolName: c.tool_name,
    summary: c.summary,
    args: argsObj,
    argsRaw: c.args_json,
    entry: c.entry,
    policy: c.policy,
    state: c.state,
    decision: c.decision,
    promptText: c.prompt_text,
    userAnswerText: c.user_answer_text,
    resultText: c.result_text,
    expiresAt: c.expires_at,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

function safeJsonParse(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 定时检查并使过期或失去授权的待确认调用失效
 */
export function expirePendingToolCalls() {
  const db = getDb();
  const now = Date.now();
  const pendingRows = db.prepare(`SELECT * FROM tool_calls WHERE state = 'pending'`).all();
  const changed = [];
  for (const row of pendingRows) {
    if (row.expires_at && row.expires_at <= now) {
      const updated = db
        .prepare(
          `UPDATE tool_calls SET state = 'expired', result_text = '确认已过期，未执行操作', updated_at = ?
           WHERE id = ? AND state = 'pending'`,
        )
        .run(now, row.id);
      if (updated.changes > 0) {
        changed.push({ id: row.id, conversationId: row.conversation_id, state: 'expired' });
      }
      continue;
    }
    const conv = db.prepare('SELECT agent_id, read_only FROM conversations WHERE id = ?').get(row.conversation_id);
    if (!conv || !conv.agent_id || conv.read_only) {
      const updated = db
        .prepare(
          `UPDATE tool_calls SET state = 'invalidated', result_text = '助手已删除或会话只读，待确认操作已失效', updated_at = ?
           WHERE id = ? AND state = 'pending'`,
        )
        .run(now, row.id);
      if (updated.changes > 0) {
        changed.push({ id: row.id, conversationId: row.conversation_id, state: 'invalidated' });
      }
      continue;
    }
    const authorized = getAuthorizedToolsForAgent(conv.agent_id, db).concat(workspaceTools(row.conversation_id));
    const stillAllowed = authorized.some((t) => t.tool_id === row.tool_id);
    if (!stillAllowed) {
      const updated = db
        .prepare(
          `UPDATE tool_calls SET state = 'invalidated', result_text = '工具授权已变更或服务已停用，未执行操作', updated_at = ?
           WHERE id = ? AND state = 'pending'`,
        )
        .run(now, row.id);
      if (updated.changes > 0) {
        changed.push({ id: row.id, conversationId: row.conversation_id, state: 'invalidated' });
      }
    }
  }
  return changed;
}

/**
 * 校验某条待确认工具调用此刻是否仍然有效
 */
function checkToolStillAuthorized(conversationId, toolCallRow) {
  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL').get(conversationId);
  if (!conv || !conv.agent_id) {
    return { ok: false, state: 'invalidated', reason: '助手已删除，待确认操作已失效' };
  }
  if (toolCallRow.expires_at && toolCallRow.expires_at <= Date.now()) {
    return { ok: false, state: 'expired', reason: '确认已过期，未执行操作' };
  }
  const authorized = getAuthorizedToolsForAgent(conv.agent_id, db).concat(workspaceTools(conv.id));
  const matched = authorized.find((t) => t.tool_id === toolCallRow.tool_id);
  if (!matched) {
    return { ok: false, state: 'invalidated', reason: '工具授权已失效或服务已停用，未执行操作' };
  }
  return { ok: true, tool: matched, conv };
}

/**
 * 从数据库读取某个消息版本的用量汇总并刷新 messages.usage_json
 */
function refreshMessageUsageSnapshot(messageId, version = 1) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT request_key, raw_usage_json FROM usage_records
       WHERE message_id = ? AND version = ?
       ORDER BY created_at ASC`,
    )
    .all(messageId, version);
  const records = rows.map((r) => ({
    requestKey: r.request_key,
    rawUsage: r.raw_usage_json ? safeJsonParse(r.raw_usage_json, null) : null,
  }));
  const snapshot = aggregateUsageRecords(records);
  const json = records.length > 0 ? JSON.stringify(snapshot) : null;
  db.prepare('UPDATE messages SET usage_json = ?, updated_at = ? WHERE id = ?').run(
    json,
    Date.now(),
    messageId,
  );
  return records.length > 0 ? snapshot : null;
}

/**
 * 从本地 response_items 表构建送给 Responses API 的完整结构化 input 数组
 * 仅保留活跃消息版本对应的项，保留 function_call / function_call_output 与 reasoning 配对
 */
function buildResponsesInput(conversationId, upToTurnIndex = null, supportsVision = false) {
  const db = getDb();
  let sql = `
    SELECT ri.payload_json
    FROM response_items ri
    JOIN messages m ON m.id = ri.message_id
    WHERE ri.conversation_id = ? AND m.is_active = 1 AND ri.version = m.version
  `;
  const params = [conversationId];
  if (upToTurnIndex !== null) {
    sql += ' AND ri.turn_index <= ?';
    params.push(upToTurnIndex);
  }
  sql += ' ORDER BY ri.turn_index ASC, ri.seq ASC';
  const rows = db.prepare(sql).all(...params);
  const items = [];
  for (const r of rows) {
    const parsed = safeJsonParse(r.payload_json, null);
    if (!supportsVision && parsed?.type === 'function_call_output' && Array.isArray(parsed.output)
      && parsed.output.some(part => part.type === 'input_image')) {
      parsed.output = parsed.output.filter(part => part.type === 'input_text').map(part => part.text).join('\n')
        + '\n[Image omitted. This model does not support vision.]';
    }
    if (parsed) items.push(parsed);
  }
  return items;
}

function toolOutput(text, imageUrl) {
  return imageUrl ? [{ type: 'input_text', text }, { type: 'input_image', image_url: imageUrl }] : text;
}

/**
 * 写入一条结构化 response_item
 */
function appendResponseItem({ conversationId, messageId, turnIndex, version = 1, seq, payload }) {
  getDb()
    .prepare(
      `INSERT INTO response_items(id, conversation_id, message_id, turn_index, version, seq, item_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      genId('rit'),
      conversationId,
      messageId,
      turnIndex,
      version,
      seq,
      String(payload?.type || 'message'),
      JSON.stringify(payload),
      Date.now(),
    );
}

/**
 * 构造人类可读的工具操作摘要
 */
function summarizeToolCall(serviceName, toolName, argsObj) {
  const keys = argsObj && typeof argsObj === 'object' ? Object.keys(argsObj) : [];
  if (keys.length === 0) return `${serviceName} · ${toolName}`;
  const preview = keys
    .slice(0, 3)
    .map((k) => {
      const val = argsObj[k];
      const text = typeof val === 'string' ? val : JSON.stringify(val);
      return `${k}=${String(text).slice(0, 28)}`;
    })
    .join('，');
  return `${serviceName} · ${toolName}（${preview}）`;
}

/**
 * 构造 Siri 可直接朗读的工具确认询问
 */
function buildSiriConfirmPrompt(serviceName, toolName, argsObj) {
  const entries = argsObj && typeof argsObj === 'object' ? Object.entries(argsObj) : [];
  if (entries.length === 0) {
    return `准备调用${serviceName}的${toolName}，是否继续？`;
  }
  const detail = entries
    .slice(0, 3)
    .map(([, v]) => (typeof v === 'string' ? v : JSON.stringify(v)))
    .join('，')
    .slice(0, 80);
  return `准备使用${serviceName}执行${toolName}：${detail}，是否继续？`;
}

/**
 * 获取会话当前的待确认工具调用（最多一个）
 */
export function getPendingToolCall(conversationId, db = getDb()) {
  return (
    db
      .prepare(
        `SELECT * FROM tool_calls
         WHERE conversation_id = ? AND state = 'pending'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(conversationId) || null
  );
}

/**
 * 判断某会话是否正在生成
 */
export function isConversationBusy(conversationId) {
  return activeJobs.has(conversationId);
}

/**
 * 停止正在执行的会话生成
 */
export function stopConversationJob(conversationId) {
  const job = activeJobs.get(conversationId);
  if (!job) return false;
  job.stopped = true;
  job.controller.abort();
  return true;
}

/**
 * 获取某会话历史是否包含图片（用于切模型校验）
 */
export function conversationHasImages(conversationId) {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM workspace_files
       WHERE conversation_id = ? AND deleted_at IS NULL AND is_image = 1 LIMIT 1`,
    )
    .get(conversationId);
  return Boolean(row);
}

/**
 * 创建新会话（网页或 Siri）并初始化工作目录
 */
export function createConversation({
  source,
  projectId = '',
  externalSessionId = null,
  title,
  agent,
  providerId,
  modelId,
  reasoningEffort = '',
}) {
  const db = getDb();
  const id = crypto.randomUUID();
  const now = Date.now();
  const cleanTitle = (String(title || '').trim() || '新对话').slice(0, 60);
  const cleanEffort = normalizeReasoningEffort(reasoningEffort || agent.reasoning_effort || '');
  db.prepare(
    `INSERT INTO conversations(id, source, external_session_id, title, agent_id, agent_name_snapshot, agent_icon_snapshot, provider_id, model_id, reasoning_effort, read_only, workspace_ready, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id,
    source,
    externalSessionId,
    cleanTitle,
    agent.id,
    agent.name,
    agent.icon || 'bot',
    providerId,
    modelId,
    cleanEffort,
    source === 'siri' ? 1 : 0,
    now,
    now,
  );
  if (projectId) db.prepare('UPDATE conversations SET project_id=? WHERE id=?').run(projectId, id);
  return db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
}

/**
 * 构造用户消息对应的 Responses input message 内容
 */
function buildUserContentParts(text, archivedFiles) {
  const content = [];
  if (text && text.trim()) {
    content.push({ type: 'input_text', text });
  }
  for (const file of archivedFiles) {
    const loaded = readWorkspaceFileForModel(file);
    if (!loaded) continue;
    if (loaded.isImage) {
      content.push({ type: 'input_image', image_url: loaded.dataUrl });
    } else {
      // 显式附加的 UTF-8 文本文件使用明确的文件名与内容边界包裹
      content.push({
        type: 'input_text',
        text: `<attached_file name="${loaded.name.replace(/"/g, "'")}">\n${loaded.text}\n</attached_file>`,
      });
    }
  }
  if (content.length === 0) {
    content.push({ type: 'input_text', text: '' });
  }
  return { type: 'message', role: 'user', content };
}

/**
 * 获取下一个可用 response_items 序号
 */
function getNextSeq(conversationId, turnIndex) {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM response_items
       WHERE conversation_id = ? AND turn_index = ?`,
    )
    .get(conversationId, turnIndex);
  return (row?.max_seq || 0) + 1;
}

/**
 * 执行一次完整的 Responses → 工具判定/执行 → 续调 Responses 循环
 * 网页通过 emit 事件推送流式增量；Siri 传 stream=false 聚合到最终回复或待确认询问
 */
async function runAssistantLoop({
  conversation,
  agent,
  modelRow,
  assistantMsgId,
  turnIndex,
  version,
  entry,
  stream,
  emit,
  controller,
}) {
  const db = getDb();
  const provider = {
    base_url: modelRow.base_url,
    api_key_enc: modelRow.api_key_enc,
  };
  const policy = entry === 'siri' ? agent.siri_policy : agent.web_policy;
  const authTools = modelRow.supports_tools ? getAuthorizedToolsForAgent(agent.id, db).concat(workspaceTools(conversation.id)) : [];
  const { defs: toolDefs, toolMap } = toResponsesTools(authTools);

  let accumulatedText = db.prepare('SELECT content_text FROM messages WHERE id = ?').get(assistantMsgId)?.content_text || '';
  let nextSeq = getNextSeq(conversation.id, turnIndex);
  let lastRound = 0;
  const loopStartAt = Date.now();
  const calcDuration = () => Math.max(0, Date.now() - loopStartAt);
  const appendText = (delta) => {
    accumulatedText += delta;
    db.prepare('UPDATE messages SET content_text = ?, updated_at = ? WHERE id = ?').run(
      accumulatedText,
      Date.now(),
      assistantMsgId,
    );
    emit?.('chat.delta', { conversationId: conversation.id, messageId: assistantMsgId, turnIndex, seq: nextSeq, delta });
  };

  try {
    for (let round = 0; round < config.maxToolRounds; round += 1) {
      lastRound = round;
      const input = buildResponsesInput(conversation.id, turnIndex, modelRow.supports_vision);
      const reqFallbackKey = genId('req');
      const roundStart = accumulatedText.length;

      const resp = await callResponsesApi({
        provider,
        modelId: modelRow.model_id,
        instructions: agent.prompt,
        input,
        tools: toolDefs,
        reasoningEffort: modelRow.supports_reasoning ? conversation.reasoning_effort || '' : '',
        stream,
        signal: controller.signal,
        onDelta: appendText,
        logMeta: {
          purpose: 'chat',
          entry: conversation.source || 'web',
          conversationId: conversation.id,
          messageId: assistantMsgId,
          providerId: modelRow.provider_id,
          providerName: provider.name || '',
        },
      });

      // 按本轮而非整条消息判断是否收到增量，兼容流式请求返回完整 JSON 的上游。
      if (accumulatedText.length === roundStart && resp.text) {
        appendText(!stream && roundStart ? `\n${resp.text}` : resp.text);
      }

      // 按上游请求唯一标识去重保存终态 usage
      const requestKey = resp.responseId ? `${modelRow.provider_id}:${resp.responseId}` : reqFallbackKey;
      db.prepare(
        `INSERT OR REPLACE INTO usage_records(id, conversation_id, message_id, turn_index, version, request_key, raw_usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        genId('usg'),
        conversation.id,
        assistantMsgId,
        turnIndex,
        version,
        requestKey,
        resp.usage ? JSON.stringify(resp.usage) : null,
        Date.now(),
      );

      // 持久化上游返回的结构化 outputItems（保留推理项与 function_call）
      for (const item of resp.outputItems) {
        appendResponseItem({
          conversationId: conversation.id,
          messageId: assistantMsgId,
          turnIndex,
          version,
          seq: nextSeq++,
          payload: item,
        });
      }

      if (resp.status === 'failed') {
        const usage = refreshMessageUsageSnapshot(assistantMsgId, version);
        const durationMs = calcDuration();
        const statusText = resp.incompleteReason || '上游生成失败';
        db.prepare(
          `UPDATE messages SET status = 'error', status_text = ?, duration_ms = ?, updated_at = ? WHERE id = ?`,
        ).run(statusText, durationMs, Date.now(), assistantMsgId);
        if (emit) {
          emit('chat.error', {
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            error: statusText,
            usage,
            durationMs,
            files: [],
          });
        }
        return { kind: 'error', text: accumulatedText || statusText, error: statusText, usage, durationMs };
      }

      if (resp.status === 'incomplete') {
        const usage = refreshMessageUsageSnapshot(assistantMsgId, version);
        const durationMs = calcDuration();
        const statusText = `回复未完成（${resp.incompleteReason || '输出中断'}）`;
        db.prepare(
          `UPDATE messages SET status = 'incomplete', status_text = ?, duration_ms = ?, updated_at = ? WHERE id = ?`,
        ).run(statusText, durationMs, Date.now(), assistantMsgId);
        if (emit) {
          emit('chat.completed', {
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            text: accumulatedText,
            status: 'incomplete',
            statusText,
            usage,
            durationMs,
            files: [],
          });
        }
        return { kind: 'incomplete', text: accumulatedText, statusText, usage, durationMs };
      }

      // 若没有工具调用，本轮完成
      if (!resp.functionCalls || resp.functionCalls.length === 0) {
        const usage = refreshMessageUsageSnapshot(assistantMsgId, version);
        const durationMs = calcDuration();
        db.prepare(
          `UPDATE messages SET status = 'completed', status_text = '', duration_ms = ?, updated_at = ? WHERE id = ?`,
        ).run(durationMs, Date.now(), assistantMsgId);
        db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(Date.now(), conversation.id);
        if (emit) {
          emit('chat.completed', {
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            text: accumulatedText,
            status: 'completed',
            statusText: '',
            usage,
            durationMs,
            files: [],
          });
        }
        return { kind: 'completed', text: accumulatedText, usage, durationMs };
      }

      // 逐项处理本轮返回的 function_call
      for (const fc of resp.functionCalls) {
        const mapped = toolMap.get(fc.name);
        let parsedArgs = {};
        let argsParseError = '';
        try {
          parsedArgs = fc.arguments ? JSON.parse(fc.arguments) : {};
          if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
            argsParseError = '工具参数必须是 JSON 对象';
          }
        } catch {
          argsParseError = '工具参数 JSON 解析失败（可能被截断）';
        }

        // 未授权 / 映射不存在 / 参数损坏 → 直接回传错误输出，绝不执行
        if (!mapped || argsParseError) {
          const errMsg = !mapped ? '未授权或不存在的工具调用' : argsParseError;
          appendResponseItem({
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            version,
            seq: nextSeq++,
            payload: { type: 'function_call_output', call_id: fc.call_id, output: errMsg },
          });
          continue;
        }

        // 执行前再次校验当前助手授权和输入 schema
        const freshAuth = getAuthorizedToolsForAgent(agent.id, db).concat(workspaceTools(conversation.id)).find(tool => tool.tool_id === mapped.tool_id);
        if (!freshAuth) {
          appendResponseItem({
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            version,
            seq: nextSeq++,
            payload: { type: 'function_call_output', call_id: fc.call_id, output: '工具授权已失效，未执行操作' },
          });
          continue;
        }
        const schemaCheck = mcpManager.validateArgs(freshAuth.input_schema_json, parsedArgs);
        if (!schemaCheck.ok) {
          appendResponseItem({
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            version,
            seq: nextSeq++,
            payload: {
              type: 'function_call_output',
              call_id: fc.call_id,
              output: `参数不符合工具 schema：${schemaCheck.error}`,
            },
          });
          continue;
        }

        const tcId = genId('tc');
        const summary = summarizeToolCall(freshAuth.service_name, freshAuth.tool_name, parsedArgs);
        const argsJson = JSON.stringify(parsedArgs);
        const textOffset = accumulatedText.length - resp.text.length + fc.textOffset;
        const now = Date.now();

        if (policy === 'manual') {
          const promptText =
            entry === 'siri'
              ? buildSiriConfirmPrompt(freshAuth.service_name, freshAuth.tool_name, parsedArgs)
              : `请确认是否执行 ${freshAuth.service_name} · ${freshAuth.tool_name}`;
          const msgText = entry === 'siri' ? promptText : accumulatedText || webConfirmationPrompt;
          db.prepare(
            `INSERT INTO tool_calls(id, conversation_id, message_id, turn_index, call_id, text_offset, service_id, service_name_snapshot, tool_id, tool_name, summary, args_json, entry, policy, state, prompt_text, expires_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'pending', ?, ?, ?, ?)`,
          ).run(
            tcId,
            conversation.id,
            assistantMsgId,
            turnIndex,
            fc.call_id,
            entry === 'siri' || !accumulatedText ? msgText.length : textOffset,
            freshAuth.service_id,
            freshAuth.service_name,
            freshAuth.tool_id,
            freshAuth.tool_name,
            summary,
            argsJson,
            entry,
            promptText,
            now + config.confirmationTtlMs,
            now,
            now,
          );

          // 若同一响应里有多项 function_call，把剩余调用暂存为 pending 队列？按规划：一个会话最多一个当前待确认操作。
          // 其余未处理调用标记为等待后续（简化：本实现只激活首个 pending，其余在后续响应或拒绝时回传）。
          const savedCall = formatToolCallDto(db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(tcId));
          const usage = refreshMessageUsageSnapshot(assistantMsgId, version);
          const durationMs = calcDuration();
          db.prepare(
            `UPDATE messages SET content_text = ?, status = 'pending_confirm', status_text = '', duration_ms = ?, updated_at = ? WHERE id = ?`,
          ).run(msgText, durationMs, now, assistantMsgId);
          db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversation.id);

          if (emit) {
            emit('tool.pending', {
              conversationId: conversation.id,
              messageId: assistantMsgId,
              turnIndex,
              toolCall: savedCall,
              text: msgText,
              usage,
              durationMs,
              files: [],
            });
          }
          return { kind: 'pending', text: msgText, toolCall: savedCall, usage, durationMs };
        }

        // 自动模式：直接执行已授权工具，并立即推送执行中状态到前端
        db.prepare(
          `INSERT INTO tool_calls(id, conversation_id, message_id, turn_index, call_id, text_offset, service_id, service_name_snapshot, tool_id, tool_name, summary, args_json, entry, policy, state, decision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', 'executing', '自动执行', ?, ?)`,
        ).run(
          tcId,
          conversation.id,
          assistantMsgId,
          turnIndex,
          fc.call_id,
          textOffset,
          freshAuth.service_id,
          freshAuth.service_name,
          freshAuth.tool_id,
          freshAuth.tool_name,
          summary,
          argsJson,
          entry,
          now,
          now,
        );

        if (emit) {
          const executingDto = formatToolCallDto(db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(tcId));
          emit('tool.result', {
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            toolCall: executingDto,
          });
        }

        let resultText = '';
        let imageUrl;
        let nextState = 'completed';
        try {
          const execRes = freshAuth.service_id === 'workspace'
            ? await executeWorkspaceTool(conversation, freshAuth.tool_name, parsedArgs, tcId, assistantMsgId, modelRow.supports_vision, controller.signal)
            : await mcpManager.executeTool(freshAuth, freshAuth.tool_name, parsedArgs, controller.signal);
          resultText = execRes.text;
          imageUrl = execRes.imageUrl;
          nextState = execRes.isError ? 'failed' : 'completed';
        } catch (err) {
          if (controller.signal.aborted) {
            nextState = 'unknown';
            resultText = '执行过程中断，无法核实外部操作结果';
          } else {
            nextState = 'failed';
            resultText = `工具执行失败：${err.message || '未知错误'}`;
          }
        }

        db.prepare(
          `UPDATE tool_calls SET state = ?, result_text = ?, updated_at = ? WHERE id = ?`,
        ).run(nextState, resultText, Date.now(), tcId);
        const callDto = formatToolCallDto(db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(tcId));
        if (emit) {
          emit('tool.result', {
            conversationId: conversation.id,
            messageId: assistantMsgId,
            turnIndex,
            toolCall: callDto,
          });
        }

        appendResponseItem({
          conversationId: conversation.id,
          messageId: assistantMsgId,
          turnIndex,
          version,
          seq: nextSeq++,
          payload: {
            type: 'function_call_output',
            call_id: fc.call_id,
            output: toolOutput(resultText, imageUrl),
          },
        });

        if (nextState === 'unknown') {
          throw Object.assign(new Error('已停止，工具执行结果未知'), { code: 'ABORTED' });
        }
      }
      // 工具结果已回传，继续下一轮 Responses 请求
    }

    // 超出最大工具轮数
    const usage = refreshMessageUsageSnapshot(assistantMsgId, version);
    const durationMs = calcDuration();
    const statusText = `工具连续调用已达到上限（${config.maxToolRounds} 轮）`;
    db.prepare(
      `UPDATE messages SET status = 'incomplete', status_text = ?, duration_ms = ?, updated_at = ? WHERE id = ?`,
    ).run(statusText, durationMs, Date.now(), assistantMsgId);
    if (emit) {
      emit('chat.completed', {
        conversationId: conversation.id,
        messageId: assistantMsgId,
        turnIndex,
        text: accumulatedText,
        status: 'incomplete',
        statusText,
        usage,
        durationMs,
        files: [],
      });
    }
    return { kind: 'incomplete', text: accumulatedText || statusText, statusText, usage, durationMs };
  } catch (err) {
    // 记录异常前已收到的用量（若存在）
    if (err?.usage) {
      const reqKey = err.responseId ? `${modelRow.provider_id}:${err.responseId}` : genId('req');
      db.prepare(
        `INSERT OR REPLACE INTO usage_records(id, conversation_id, message_id, turn_index, version, request_key, raw_usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        genId('usg'),
        conversation.id,
        assistantMsgId,
        turnIndex,
        version,
        reqKey,
        JSON.stringify(err.usage),
        Date.now(),
      );
    }
    const usage = refreshMessageUsageSnapshot(assistantMsgId, version);
    const durationMs = calcDuration();
    const now = Date.now();
    if (err?.code === 'ABORTED' || controller.signal.aborted) {
      const statusText = '已停止 · 回复不完整';
      db.prepare(`UPDATE messages SET status = 'stopped', status_text = ?, duration_ms = ?, updated_at = ? WHERE id = ?`).run(
        statusText,
        durationMs,
        now,
        assistantMsgId,
      );
      if (emit) {
        emit('chat.stopped', {
          conversationId: conversation.id,
          messageId: assistantMsgId,
          turnIndex,
          text: accumulatedText,
          status: 'stopped',
          statusText,
          usage,
          durationMs,
          files: [],
        });
      }
      return { kind: 'stopped', text: accumulatedText, statusText, usage, durationMs };
    }
    const isTimeout = err?.code === 'TIMEOUT';
    const status = isTimeout ? 'timeout' : 'error';
    const statusText = err?.message || (isTimeout ? '上游响应超时' : '对话请求失败');
    db.prepare(`UPDATE messages SET status = ?, status_text = ?, duration_ms = ?, updated_at = ? WHERE id = ?`).run(
      status,
      statusText,
      durationMs,
      now,
      assistantMsgId,
    );
    if (emit) {
      emit('chat.error', {
        conversationId: conversation.id,
        messageId: assistantMsgId,
        turnIndex,
        error: statusText,
        text: accumulatedText,
        status,
        statusText,
        usage,
        durationMs,
        files: [],
      });
    }
    return {
      kind: isTimeout ? 'timeout' : 'error',
      text: accumulatedText || statusText,
      error: statusText,
      usage,
      durationMs,
      round: lastRound,
    };
  }
}

/**
 * 网页端发送消息（新建或续聊）
 */
export async function handleWebChatSend({
  conversationId = '',
  projectId = '',
  references = [],
  templateVersion = '',
  directory = '',
  agentId = '',
  providerId = '',
  modelId = '',
  reasoningEffort = '',
  text = '',
  draftIds = [],
  emit,
}) {
  const db = getDb();
  const cleanText = String(text || '').trim();
  const ids = Array.isArray(draftIds) ? draftIds.filter(Boolean) : [];
  if (!Array.isArray(references) || references.length + ids.length > config.maxAttachmentsPerMessage) throw new Error('附件数量无效');
  if (!cleanText && ids.length === 0 && !references.length) {
    throw Object.assign(new Error('请输入消息或添加附件'), { status: 400 });
  }
  if (cleanText.length > config.maxTextInputChars) {
    throw Object.assign(new Error('消息文本过长，请精简后重试'), { status: 400 });
  }

  let conversation = null;
  let agent = null;
  let targetProviderId = providerId;
  let targetModelId = modelId;

  if (conversationId) {
    conversation = db
      .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
      .get(conversationId);
    if (!conversation) {
      throw Object.assign(new Error('对话不存在'), { status: 404 });
    }
    if (conversation.source === 'siri') {
      throw Object.assign(new Error('Siri / 快捷指令会话仅供查看'), { status: 409 });
    }
    if (!conversation.agent_id || conversation.read_only) {
      throw Object.assign(new Error('该助手已删除，会话仅可查看'), { status: 409 });
    }
    agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(conversation.agent_id);
    if (!agent) {
      throw Object.assign(new Error('该助手已删除，会话仅可查看'), { status: 409 });
    }
    // 使用会话当前绑定的模型
    targetProviderId = conversation.provider_id;
    targetModelId = conversation.model_id;
  } else {
    const pickAgentId = agentId || getSetting('web_default_agent_id', '');
    if (!pickAgentId) {
      throw Object.assign(new Error('请先选择助手'), { status: 400 });
    }
    agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(pickAgentId);
    if (!agent) {
      throw Object.assign(new Error('所选助手不存在'), { status: 400 });
    }
    targetProviderId = providerId || agent.provider_id;
    targetModelId = modelId || agent.model_id;
  }

  if (conversation && isConversationBusy(conversation.id)) {
    throw Object.assign(new Error('当前对话正在生成回复，请稍候'), { status: 409 });
  }
  if (conversation && getPendingToolCall(conversation.id, db)) {
    throw Object.assign(new Error('请先处理当前待确认的工具调用'), { status: 409 });
  }

  const modelRow = getModelWithProvider(targetProviderId, targetModelId, db);
  if (!modelRow) {
    throw Object.assign(new Error('所选模型不可用，请在「上游与模型」中检查配置'), { status: 400 });
  }

  if (projectId && (!db.prepare('SELECT id FROM projects WHERE id=?').get(projectId) || (conversation && conversation.project_id !== projectId))) throw new Error('项目不存在或会话归属不符');
  for (const reference of references) {
    const node = byId(reference.id);
    if (!node || node.space !== (conversation?.project_id || conversationId || projectId)) throw new Error('文件不属于当前空间');
    if (node.mime.startsWith('image/') && !modelRow.supports_vision) throw new Error('当前模型不支持图片');
  }
  if (!conversation) {
    const title = cleanText.slice(0, 24) || '新附件对话';
    conversation = createConversation({
      source: 'web',
      projectId,
      title,
      agent,
      providerId: modelRow.provider_id,
      modelId: modelRow.model_id,
      reasoningEffort: normalizeReasoningEffort(reasoningEffort || agent.reasoning_effort || ''),
    });
    if (!projectId && templateVersion) importTemplate(conversation.id, agent.id, templateVersion);
  } else if (typeof reasoningEffort === 'string') {
    const nextEffort = normalizeReasoningEffort(reasoningEffort);
    if (nextEffort !== (conversation.reasoning_effort || '')) {
      db.prepare('UPDATE conversations SET reasoning_effort = ? WHERE id = ?').run(
        nextEffort,
        conversation.id,
      );
      conversation.reasoning_effort = nextEffort;
    }
  }

  // 计算轮次号
  const turnRow = db
    .prepare('SELECT COALESCE(MAX(turn_index), 0) AS max_turn FROM messages WHERE conversation_id = ?')
    .get(conversation.id);
  const turnIndex = (turnRow?.max_turn || 0) + 1;
  const userMsgId = genId('msg');
  const assistantMsgId = genId('msg');
  const modelLabel = `${modelRow.provider_name} · ${modelRow.model_id}`;
  const now = Date.now();

  // 检查草稿图片与模型能力（在归档前校验）
  if (ids.length > 0 && !modelRow.supports_vision) {
    for (const draftId of ids) {
      const dr = db.prepare('SELECT is_image FROM draft_uploads WHERE id = ?').get(draftId);
      if (dr?.is_image) {
        throw Object.assign(new Error('当前模型不支持图片，请切换支持图片的模型'), { status: 400 });
      }
    }
  }
  if (!modelRow.supports_vision && conversationHasImages(conversation.id)) {
    throw Object.assign(new Error('当前会话历史包含图片，请切换支持图片的模型'), { status: 400 });
  }

  // 持久化用户消息
  db.prepare(
    `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
     VALUES (?, ?, ?, 'user', 1, 1, ?, '', 'completed', '', ?, ?)`,
  ).run(userMsgId, conversation.id, turnIndex, cleanText, now, now);

  // 归档草稿附件到本会话工作目录
  let archivedFiles = [];
  if (ids.length > 0 || references.length) {
    try {
      archivedFiles = archiveDraftsToConversation({
        conversationId: conversation.id,
        messageId: userMsgId,
        draftIds: ids,
        references,
        directory,
      });
    } catch (err) {
      db.prepare('DELETE FROM messages WHERE id = ?').run(userMsgId);
      throw Object.assign(new Error(err.message || '附件归档失败'), { status: 400 });
    }
  }

  // 保存结构化用户输入项
  const userPayload = buildUserContentParts(cleanText, archivedFiles);
  appendResponseItem({
    conversationId: conversation.id,
    messageId: userMsgId,
    turnIndex,
    version: 1,
    seq: 1,
    payload: userPayload,
  });

  // 创建占位助手消息
  db.prepare(
    `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
     VALUES (?, ?, ?, 'assistant', 1, 1, '', ?, 'running', '', ?, ?)`,
  ).run(assistantMsgId, conversation.id, turnIndex, modelLabel, now, now);
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversation.id);

  const controller = new AbortController();
  activeJobs.set(conversation.id, { controller, messageId: assistantMsgId, stopped: false });

  if (emit) {
    emit('chat.started', {
      conversation: formatConversationDto(conversation),
      turnIndex,
      userMessage: {
        id: userMsgId,
        conversationId: conversation.id,
        turnIndex,
        role: 'user',
        version: 1,
        text: cleanText,
        files: archivedFiles,
        createdAt: now,
      },
      assistantMessage: {
        id: assistantMsgId,
        conversationId: conversation.id,
        turnIndex,
        role: 'assistant',
        version: 1,
        text: '',
        modelLabel,
        status: 'running',
        statusText: '',
        usage: null,
        files: [],
        toolCalls: [],
        createdAt: now,
      },
    });
  }

  try {
    return await runAssistantLoop({
      conversation,
      agent,
      modelRow,
      assistantMsgId,
      turnIndex,
      version: 1,
      entry: 'web',
      stream: true,
      emit,
      controller,
    });
  } finally {
    activeJobs.delete(conversation.id);
  }
}

/**
 * 网页端重新生成最后一轮助手回复（单独版本与用量计量，不重复归档附件）
 */
export async function handleWebChatRegenerate({ conversationId, emit }) {
  const db = getDb();
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND deleted_at IS NULL')
    .get(conversationId);
  if (!conv) throw Object.assign(new Error('对话不存在'), { status: 404 });
  if (conv.source === 'siri' || !conv.agent_id || conv.read_only) {
    throw Object.assign(new Error('此对话仅可查看，不能重新生成'), { status: 409 });
  }
  if (isConversationBusy(conv.id)) {
    throw Object.assign(new Error('当前对话正在生成中'), { status: 409 });
  }
  if (getPendingToolCall(conv.id, db)) {
    throw Object.assign(new Error('请先处理待确认的工具调用'), { status: 409 });
  }

  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(conv.agent_id);
  if (!agent) throw Object.assign(new Error('该助手已删除'), { status: 409 });
  const modelRow = getModelWithProvider(conv.provider_id, conv.model_id, db);
  if (!modelRow) throw Object.assign(new Error('当前绑定模型不可用'), { status: 400 });

  const lastUser = db
    .prepare(
      `SELECT * FROM messages WHERE conversation_id = ? AND role = 'user' AND is_active = 1
       ORDER BY turn_index DESC LIMIT 1`,
    )
    .get(conv.id);
  if (!lastUser) throw Object.assign(new Error('没有可重新生成的消息'), { status: 400 });

  const lastAssistant = db
    .prepare(
      `SELECT * FROM messages WHERE conversation_id = ? AND turn_index = ? AND role = 'assistant'
       ORDER BY version DESC LIMIT 1`,
    )
    .get(conv.id, lastUser.turn_index);
  // 若最后轮次存在工具调用记录，阻止直接重写以免外部副作用重复
  if (lastAssistant) {
    const hasCalls = db
      .prepare('SELECT 1 FROM tool_calls WHERE conversation_id = ? AND turn_index = ? LIMIT 1')
      .get(conv.id, lastUser.turn_index);
    if (hasCalls) {
      throw Object.assign(new Error('本轮已涉及工具调用，不能直接重新生成'), { status: 409 });
    }
  }

  const nextVersion = (lastAssistant?.version || 0) + 1;
  const newMsgId = genId('msg');
  const now = Date.now();
  const modelLabel = `${modelRow.provider_name} · ${modelRow.model_id}`;

  runTransaction((tx) => {
    tx.prepare(
      `UPDATE messages SET is_active = 0 WHERE conversation_id = ? AND turn_index = ? AND role = 'assistant'`,
    ).run(conv.id, lastUser.turn_index);
    tx.prepare(
      `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
       VALUES (?, ?, ?, 'assistant', ?, 1, '', ?, 'running', '', ?, ?)`,
    ).run(newMsgId, conv.id, lastUser.turn_index, nextVersion, modelLabel, now, now);
  }, db);

  const controller = new AbortController();
  activeJobs.set(conv.id, { controller, messageId: newMsgId, stopped: false });

  if (emit) {
    emit('chat.started', {
      conversation: formatConversationDto(conv),
      turnIndex: lastUser.turn_index,
      replacedMessageId: lastAssistant?.id || '',
      assistantMessage: {
        id: newMsgId,
        conversationId: conv.id,
        turnIndex: lastUser.turn_index,
        role: 'assistant',
        version: nextVersion,
        text: '',
        modelLabel,
        status: 'running',
        statusText: '',
        usage: null,
        files: [],
        toolCalls: [],
        createdAt: now,
      },
    });
  }

  try {
    return await runAssistantLoop({
      conversation: conv,
      agent,
      modelRow,
      assistantMsgId: newMsgId,
      turnIndex: lastUser.turn_index,
      version: nextVersion,
      entry: 'web',
      stream: true,
      emit,
      controller,
    });
  } finally {
    activeJobs.delete(conv.id);
  }
}

/**
 * 网页端确认或拒绝工具调用（通过 SQLite 条件更新一次性消费）
 */
export async function handleWebToolConfirm({ conversationId, toolCallId, approve, emit }) {
  const db = getDb();
  if (isConversationBusy(conversationId)) {
    throw Object.assign(new Error('当前对话正在处理中，请稍候'), { status: 409 });
  }
  const tc = db
    .prepare('SELECT * FROM tool_calls WHERE id = ? AND conversation_id = ?')
    .get(toolCallId, conversationId);
  if (!tc) throw Object.assign(new Error('工具确认记录不存在'), { status: 404 });
  if (tc.state !== 'pending') {
    throw Object.assign(new Error('该操作已处理或已失效，请勿重复提交'), { status: 409 });
  }

  const authCheck = checkToolStillAuthorized(conversationId, tc);
  const now = Date.now();
  if (!authCheck.ok) {
    db.prepare(
      `UPDATE tool_calls SET state = ?, result_text = ?, updated_at = ? WHERE id = ? AND state = 'pending'`,
    ).run(authCheck.state, authCheck.reason, now, tc.id);
    const updated = formatToolCallDto(db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(tc.id));
    if (emit) {
      emit('tool.result', {
        conversationId,
        messageId: tc.message_id,
        turnIndex: tc.turn_index,
        toolCall: updated,
      });
    }
    throw Object.assign(new Error(authCheck.reason), { status: 409 });
  }

  const conv = authCheck.conv;
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(conv.agent_id);
  const modelRow = getModelWithProvider(conv.provider_id, conv.model_id, db);
  if (!agent || !modelRow) {
    throw Object.assign(new Error('助手或模型已不可用'), { status: 409 });
  }

  // 条件更新一次性消费 pending
  const consumed = db
    .prepare(
      `UPDATE tool_calls SET state = ?, decision = ?, updated_at = ?
       WHERE id = ? AND state = 'pending' AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .run(approve ? 'executing' : 'denied', approve ? '用户同意' : '用户拒绝', now, tc.id, now);
  if (consumed.changes === 0) {
    throw Object.assign(new Error('该确认已过期或已被处理'), { status: 409 });
  }

  const controller = new AbortController();
  activeJobs.set(conv.id, { controller, messageId: tc.message_id, stopped: false });

  try {
    let resultText = '';
    let imageUrl;
    if (approve) {
      const parsedArgs = safeJsonParse(tc.args_json, {});
      let nextState = 'completed';
      try {
        const execRes = authCheck.tool.service_id === 'workspace'
          ? await executeWorkspaceTool(conv, tc.tool_name, parsedArgs, tc.id, tc.message_id, modelRow.supports_vision, controller.signal)
          : await mcpManager.executeTool(authCheck.tool, tc.tool_name, parsedArgs, controller.signal);
        resultText = execRes.text;
        imageUrl = execRes.imageUrl;
        nextState = execRes.isError ? 'failed' : 'completed';
      } catch (err) {
        if (controller.signal.aborted) {
          nextState = 'unknown';
          resultText = '执行过程中断，无法核实外部操作结果';
        } else {
          nextState = 'failed';
          resultText = `工具执行失败：${err.message || '未知错误'}`;
        }
      }
      db.prepare(`UPDATE tool_calls SET state = ?, result_text = ?, updated_at = ? WHERE id = ?`).run(
        nextState,
        resultText,
        Date.now(),
        tc.id,
      );
    } else {
      resultText = '用户已拒绝本次工具调用，未执行操作。';
      db.prepare(`UPDATE tool_calls SET result_text = ?, updated_at = ? WHERE id = ?`).run(
        resultText,
        Date.now(),
        tc.id,
      );
    }

    const updatedCall = formatToolCallDto(db.prepare('SELECT * FROM tool_calls WHERE id = ?').get(tc.id));
    if (emit) {
      emit('tool.result', {
        conversationId: conv.id,
        messageId: tc.message_id,
        turnIndex: tc.turn_index,
        toolCall: updatedCall,
      });
    }

    // 把 tool 结果回传至原调用链并创建新回复消息（只计新增请求的用量，避免重复累加）
    const replyMsgId = genId('msg');
    const nextTurnRow = db
      .prepare('SELECT COALESCE(MAX(turn_index), 0) AS max_turn FROM messages WHERE conversation_id = ?')
      .get(conv.id);
    const replyTurnIndex = tc.turn_index;
    const seq = getNextSeq(conv.id, replyTurnIndex);
    appendResponseItem({
      conversationId: conv.id,
      messageId: tc.message_id,
      turnIndex: replyTurnIndex,
      version: 1,
      seq,
      payload: {
        type: 'function_call_output',
        call_id: tc.call_id,
        output: toolOutput(resultText, imageUrl),
      },
    });

    const newTurn = (nextTurnRow?.max_turn || 0) + 1;
    const now2 = Date.now();
    const modelLabel = `${modelRow.provider_name} · ${modelRow.model_id}`;
    db.prepare(
      `UPDATE messages SET status = 'completed', updated_at = ? WHERE id = ?`,
    ).run(now2, tc.message_id);
    db.prepare(
      `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
       VALUES (?, ?, ?, 'assistant', 1, 1, '', ?, 'running', '', ?, ?)`,
    ).run(replyMsgId, conv.id, newTurn, modelLabel, now2, now2);

    if (emit) {
      emit('chat.started', {
        conversation: formatConversationDto(conv),
        turnIndex: newTurn,
        assistantMessage: {
          id: replyMsgId,
          conversationId: conv.id,
          turnIndex: newTurn,
          role: 'assistant',
          version: 1,
          text: '',
          modelLabel,
          status: 'running',
          statusText: '',
          usage: null,
          files: [],
          toolCalls: [],
          createdAt: now2,
        },
      });
    }

    return await runAssistantLoop({
      conversation: conv,
      agent,
      modelRow,
      assistantMsgId: replyMsgId,
      turnIndex: newTurn,
      version: 1,
      entry: 'web',
      stream: true,
      emit,
      controller,
    });
  } finally {
    activeJobs.delete(conv.id);
  }
}

/**
 * 调用辅助模型对 Siri 自然语言确认回答进行严格三分类（不提供任何工具，不发送全量历史）
 */
async function classifySiriConfirmation({ promptText, summary, userAnswer }) {
  const db = getDb();
  const auxProviderId = getSetting('aux_provider_id', '');
  const auxModelId = getSetting('aux_model_id', '');
  if (!auxProviderId || !auxModelId) {
    return { ok: false, error: '尚未配置用于意图判断的辅助模型，无法执行操作。' };
  }
  const auxModel = getModelWithProvider(auxProviderId, auxModelId, db);
  if (!auxModel) {
    return { ok: false, error: '辅助模型当前不可用，未执行操作。' };
  }

  const instructions = [
    '你是工具操作确认的意图分类器。',
    '仅根据【待确认操作摘要】、【刚才的询问】和【用户回答】，判断用户是否明确同意按原参数执行该操作。',
    '只允许输出一个 JSON 对象，不要包含 Markdown 代码块或任何多余文字。',
    '格式：{"decision":"approve"|"deny"|"unclear"}',
    '规则：',
    '- 只有用户明确、无条件同意按原操作执行时，输出 approve。',
    '- 用户拒绝、取消、说先不用或表示不想执行时，输出 deny。',
    '- 回答含糊、提出修改时间/地点/参数等新条件、或与问题无关时，输出 unclear。',
  ].join('\n');

  const input = [
    {
      type: 'message',
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: `【待确认操作摘要】\n${summary}\n\n【刚才的询问】\n${promptText}\n\n【用户回答】\n${userAnswer}`,
        },
      ],
    },
  ];

  try {
    const resp = await callResponsesApi({
      provider: { base_url: auxModel.base_url, api_key_enc: auxModel.api_key_enc },
      modelId: auxModel.model_id,
      instructions,
      input,
      tools: [], // 严禁向辅助模型提供任何工具
      stream: false,
      timeoutMs: config.auxTimeoutMs,
      logMeta: {
        purpose: 'aux',
        entry: 'siri',
        providerId: auxModel.provider_id || '',
        providerName: auxModel.provider_name || '',
      },
    });
    const raw = String(resp.text || '').trim();
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const parsed = JSON.parse(cleaned);
    const decision = parsed?.decision;
    if (decision !== 'approve' && decision !== 'deny' && decision !== 'unclear') {
      return { ok: false, error: '辅助模型返回了无效的判定结果，未执行操作。' };
    }
    return { ok: true, decision };
  } catch (err) {
    return {
      ok: false,
      error: err?.code === 'TIMEOUT' ? '辅助模型判断超时，未执行操作。' : '辅助模型判断失败，未执行操作。',
    };
  }
}

/**
 * Siri / 快捷指令统一处理入口（含去重、助手绑定隔离、待确认自然语言判定）
 * 返回：{ httpStatus: number, text: string }
 */
export async function handleShortcutChat({ externalSessionId, requestId = '', text }) {
  const db = getDb();
  const cleanSessionId = String(externalSessionId || '').trim();
  const rawReqId = String(requestId || '').trim();
  const hasExplicitReqId = Boolean(rawReqId);
  const cleanReqId = hasExplicitReqId ? rawReqId : genId('sreq');
  const cleanText = String(text || '').trim();

  if (!cleanSessionId || !cleanText) {
    return { httpStatus: 400, text: '请求缺少必要的会话标识或文本内容。' };
  }
  if (cleanText.length > config.maxTextInputChars) {
    return { httpStatus: 400, text: '输入文本过长，请缩短后再试。' };
  }

  const payloadHash = crypto.createHash('sha256').update(cleanText).digest('hex');

  // 查找是否已有同 externalSessionId 的会话
  let conv = db
    .prepare('SELECT * FROM conversations WHERE external_session_id = ? AND deleted_at IS NULL')
    .get(cleanSessionId);

  // 若是已有会话且调用方显式传入了 request_id，先执行请求去重（先去重，再判断是否为确认回答）
  if (conv) {
    if (hasExplicitReqId) {
      const existingReq = db
        .prepare('SELECT * FROM shortcut_requests WHERE conversation_id = ? AND request_id = ?')
        .get(conv.id, cleanReqId);
      if (existingReq) {
        if (existingReq.payload_hash !== payloadHash) {
          return { httpStatus: 409, text: '相同请求标识对应了不同的内容，请重新生成请求标识。' };
        }
        if (existingReq.status === 'processing') {
          return { httpStatus: 409, text: '上一条请求仍在处理中，请稍后重试。' };
        }
        return { httpStatus: existingReq.http_status, text: existingReq.response_text };
      }
    }
    // 禁止用网页会话 ID 伪装
    if (conv.source !== 'siri') {
      return { httpStatus: 409, text: '会话标识冲突，请重新开始对话。' };
    }
    // 已有会话绑定原助手；已删除则返回 409，绝不转交其他助手
    if (!conv.agent_id) {
      return { httpStatus: 409, text: '该助手已删除，请重新开始对话' };
    }
    if (isConversationBusy(conv.id)) {
      return { httpStatus: 409, text: '上一条请求仍在处理中，请稍后重试。' };
    }
  } else {
    // 防止传入网页内部会话 ID 试图接管
    const clashWeb = db.prepare('SELECT source FROM conversations WHERE id = ?').get(cleanSessionId);
    if (clashWeb) {
      return { httpStatus: 409, text: '会话标识冲突，请重新开始对话。' };
    }
    // 新会话：只读取 Siri 设置中的助手及其默认模型，不回退网页默认助手
    const siriAgentId = getSetting('siri_agent_id', '');
    if (!siriAgentId) {
      return { httpStatus: 503, text: '请先在网页的 Siri 设置中选择助手' };
    }
    const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(siriAgentId);
    if (!agent) {
      return { httpStatus: 503, text: '请先在网页的 Siri 设置中选择可用助手' };
    }
    const modelRow = getModelWithProvider(agent.provider_id, agent.model_id, db);
    if (!modelRow) {
      return { httpStatus: 503, text: 'Siri 助手的默认模型不可用，请在网页设置中检查' };
    }
    conv = createConversation({
      source: 'siri',
      externalSessionId: cleanSessionId,
      title: cleanText.slice(0, 22) || '快捷指令对话',
      agent,
      providerId: modelRow.provider_id,
      modelId: modelRow.model_id,
    });
  }

  // 记录去重占位
  const now = Date.now();
  try {
    db.prepare(
      `INSERT INTO shortcut_requests(conversation_id, request_id, payload_hash, status, response_text, http_status, created_at, updated_at)
       VALUES (?, ?, ?, 'processing', '', 200, ?, ?)`,
    ).run(conv.id, cleanReqId, payloadHash, now, now);
  } catch {
    return { httpStatus: 409, text: '请求正在处理中，请稍后重试。' };
  }

  const finishRequest = (httpStatus, responseText, status = 'completed') => {
    const cleanResp = String(responseText || '').trim() || '已完成处理。';
    db.prepare(
      `UPDATE shortcut_requests SET status = ?, http_status = ?, response_text = ?, updated_at = ?
       WHERE conversation_id = ? AND request_id = ?`,
    ).run(status, httpStatus, cleanResp, Date.now(), conv.id, cleanReqId);
    return { httpStatus, text: cleanResp };
  };

  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(conv.agent_id);
  if (!agent) {
    return finishRequest(409, '该助手已删除，请重新开始对话', 'error');
  }
  const modelRow = getModelWithProvider(conv.provider_id, conv.model_id, db);
  if (!modelRow) {
    return finishRequest(503, '该对话绑定的模型当前不可用', 'error');
  }

  const controller = new AbortController();
  activeJobs.set(conv.id, { controller, messageId: '', stopped: false });

  try {
    const pendingTc = getPendingToolCall(conv.id, db);
    const turnRow = db
      .prepare('SELECT COALESCE(MAX(turn_index), 0) AS max_turn FROM messages WHERE conversation_id = ?')
      .get(conv.id);
    const nextTurn = (turnRow?.max_turn || 0) + 1;

    // 分支 A：当前会话存在待确认工具调用 → 走辅助模型自然语言意图判断
    if (pendingTc) {
      const userMsgId = genId('msg');
      db.prepare(
        `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 1, 1, ?, '', 'completed', '', ?, ?)`,
      ).run(userMsgId, conv.id, nextTurn, cleanText, Date.now(), Date.now());

      const authCheck = checkToolStillAuthorized(conv.id, pendingTc);
      if (!authCheck.ok) {
        db.prepare(
          `UPDATE tool_calls SET state = ?, user_answer_text = ?, result_text = ?, updated_at = ?
           WHERE id = ? AND state = 'pending'`,
        ).run(authCheck.state, cleanText, authCheck.reason, Date.now(), pendingTc.id);
        const replyId = genId('msg');
        db.prepare(
          `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
           VALUES (?, ?, ?, 'assistant', 1, 1, ?, ?, 'completed', '', ?, ?)`,
        ).run(replyId, conv.id, nextTurn + 1, authCheck.reason, `${modelRow.provider_name} · ${modelRow.model_id}`, Date.now(), Date.now());
        return finishRequest(200, authCheck.reason, 'completed');
      }

      const cls = await classifySiriConfirmation({
        promptText: pendingTc.prompt_text,
        summary: pendingTc.summary,
        userAnswer: cleanText,
      });

      if (!cls.ok) {
        // 辅助模型故障/未配置：不执行，也不消费待确认（提示可朗读原因）
        db.prepare(
          `UPDATE tool_calls SET user_answer_text = ?, decision = '判断失败', updated_at = ? WHERE id = ?`,
        ).run(cleanText, Date.now(), pendingTc.id);
        const replyId = genId('msg');
        db.prepare(
          `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
           VALUES (?, ?, ?, 'assistant', 1, 1, ?, ?, 'error', ?, ?, ?)`,
        ).run(replyId, conv.id, nextTurn + 1, cls.error, `${modelRow.provider_name} · ${modelRow.model_id}`, cls.error, Date.now(), Date.now());
        return finishRequest(200, cls.error, 'completed');
      }

      if (cls.decision === 'unclear') {
        const clarifyText = `我没有完全确认你的意思，原操作尚未执行。${pendingTc.prompt_text}`;
        db.prepare(
          `UPDATE tool_calls SET user_answer_text = ?, decision = '不明确 · unclear', updated_at = ? WHERE id = ?`,
        ).run(cleanText, Date.now(), pendingTc.id);
        const replyId = genId('msg');
        db.prepare(
          `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
           VALUES (?, ?, ?, 'assistant', 1, 1, ?, ?, 'completed', '需要澄清 · unclear', ?, ?)`,
        ).run(replyId, conv.id, nextTurn + 1, clarifyText, `${modelRow.provider_name} · ${modelRow.model_id}`, Date.now(), Date.now());
        return finishRequest(200, clarifyText, 'completed');
      }

      // 明确同意或拒绝：通过条件更新一次性消费
      const approve = cls.decision === 'approve';
      const now2 = Date.now();
      const consumed = db
        .prepare(
          `UPDATE tool_calls SET state = ?, decision = ?, user_answer_text = ?, updated_at = ?
           WHERE id = ? AND state = 'pending' AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .run(
          approve ? 'executing' : 'denied',
          approve ? '明确同意 · approve' : '拒绝 · deny',
          cleanText,
          now2,
          pendingTc.id,
          now2,
        );
      if (consumed.changes === 0) {
        return finishRequest(200, '该操作确认已过期或已处理，未重复执行。', 'completed');
      }

      let toolOutputText = '';
      if (approve) {
        const parsedArgs = safeJsonParse(pendingTc.args_json, {});
        let nextState = 'completed';
        try {
          const execRes = await mcpManager.executeTool(
            authCheck.tool,
            pendingTc.tool_name,
            parsedArgs,
            controller.signal,
          );
          toolOutputText = execRes.text;
          nextState = execRes.isError ? 'failed' : 'completed';
        } catch (err) {
          nextState = controller.signal.aborted ? 'unknown' : 'failed';
          toolOutputText =
            nextState === 'unknown'
              ? '执行过程中断，无法核实外部操作结果'
              : `工具执行失败：${err.message || '未知错误'}`;
        }
        db.prepare(`UPDATE tool_calls SET state = ?, result_text = ?, updated_at = ? WHERE id = ?`).run(
          nextState,
          toolOutputText,
          Date.now(),
          pendingTc.id,
        );
      } else {
        toolOutputText = '用户已拒绝本次工具调用，未执行操作。';
        db.prepare(`UPDATE tool_calls SET result_text = ?, updated_at = ? WHERE id = ?`).run(
          toolOutputText,
          Date.now(),
          pendingTc.id,
        );
      }

      // 将工具结果回传原调用链并继续主模型生成最终答复
      appendResponseItem({
        conversationId: conv.id,
        messageId: pendingTc.message_id,
        turnIndex: pendingTc.turn_index,
        version: 1,
        seq: getNextSeq(conv.id, pendingTc.turn_index),
        payload: {
          type: 'function_call_output',
          call_id: pendingTc.call_id,
          output: toolOutputText,
        },
      });
      db.prepare(`UPDATE messages SET status = 'completed', updated_at = ? WHERE id = ?`).run(
        Date.now(),
        pendingTc.message_id,
      );

      const finalMsgId = genId('msg');
      const finalTurn = nextTurn + 1;
      db.prepare(
        `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
         VALUES (?, ?, ?, 'assistant', 1, 1, '', ?, 'running', '', ?, ?)`,
      ).run(finalMsgId, conv.id, finalTurn, `${modelRow.provider_name} · ${modelRow.model_id}`, Date.now(), Date.now());

      const loopRes = await runAssistantLoop({
        conversation: conv,
        agent,
        modelRow,
        assistantMsgId: finalMsgId,
        turnIndex: finalTurn,
        version: 1,
        entry: 'siri',
        stream: false,
        emit: null,
        controller,
      });

      if (loopRes.kind === 'error' || loopRes.kind === 'timeout') {
        return finishRequest(loopRes.kind === 'timeout' ? 504 : 502, loopRes.error || '上游服务暂时不可用', 'error');
      }
      return finishRequest(200, loopRes.text, 'completed');
    }

    // 分支 B：常规新提问
    const userMsgId = genId('msg');
    const assistantMsgId = genId('msg');
    const ts = Date.now();
    db.prepare(
      `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
       VALUES (?, ?, ?, 'user', 1, 1, ?, '', 'completed', '', ?, ?)`,
    ).run(userMsgId, conv.id, nextTurn, cleanText, ts, ts);
    appendResponseItem({
      conversationId: conv.id,
      messageId: userMsgId,
      turnIndex: nextTurn,
      version: 1,
      seq: 1,
      payload: buildUserContentParts(cleanText, []),
    });
    db.prepare(
      `INSERT INTO messages(id, conversation_id, turn_index, role, version, is_active, content_text, model_label_snapshot, status, status_text, created_at, updated_at)
       VALUES (?, ?, ?, 'assistant', 1, 1, '', ?, 'running', '', ?, ?)`,
    ).run(assistantMsgId, conv.id, nextTurn, `${modelRow.provider_name} · ${modelRow.model_id}`, ts, ts);

    const loopRes = await runAssistantLoop({
      conversation: conv,
      agent,
      modelRow,
      assistantMsgId,
      turnIndex: nextTurn,
      version: 1,
      entry: 'siri',
      stream: false,
      emit: null,
      controller,
    });

    if (loopRes.kind === 'error' || loopRes.kind === 'timeout') {
      return finishRequest(
        loopRes.kind === 'timeout' ? 504 : 502,
        loopRes.error || '上游服务暂时不可用，请稍后重试。',
        'error',
      );
    }
    return finishRequest(200, loopRes.text, 'completed');
  } catch (err) {
    return finishRequest(502, err?.message || '处理请求失败，请稍后重试。', 'error');
  } finally {
    activeJobs.delete(conv.id);
  }
}

/**
 * 同步删除助手后的状态：解除绑定、关联会话只读、待确认失效、停止关联任务
 */
export function deleteAgentAtomically(agentId) {
  const db = getDb();
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
  if (!agent) return null;

  const affectedConvs = db
    .prepare('SELECT id FROM conversations WHERE agent_id = ? AND deleted_at IS NULL')
    .all(agentId);
  for (const c of affectedConvs) {
    stopConversationJob(c.id);
  }

  const now = Date.now();
  return runTransaction((tx) => {
    const affectedWeb = getSetting('web_default_agent_id', '', tx) === agentId;
    const affectedSiri = getSetting('siri_agent_id', '', tx) === agentId;

    if (affectedWeb) tx.prepare(`DELETE FROM settings WHERE key = 'web_default_agent_id'`).run();
    if (affectedSiri) tx.prepare(`DELETE FROM settings WHERE key = 'siri_agent_id'`).run();

    tx.prepare(
      `UPDATE conversations SET agent_id = NULL, read_only = 1, agent_name_snapshot = ?, updated_at = ?
       WHERE agent_id = ?`,
    ).run(agent.name, now, agentId);

    tx.prepare(
      `UPDATE tool_calls SET state = 'invalidated', result_text = '助手已删除，待确认操作已失效', updated_at = ?
       WHERE state = 'pending' AND conversation_id IN (SELECT id FROM conversations WHERE agent_id IS NULL)`,
    ).run(now);

    tx.prepare('DELETE FROM agents WHERE id = ?').run(agentId);

    return {
      deletedAgentName: agent.name,
      affectedWeb,
      affectedSiri,
      affectedConversationCount: affectedConvs.length,
    };
  }, db);
}

import crypto from 'node:crypto';
import express from 'express';
import { deleteSetting, getDb, getSetting, runTransaction, setSetting } from '../db.js';
import { decryptSecret, encryptSecret } from '../security/auth.js';
import { deleteAgentAtomically, expirePendingToolCalls } from '../services/chat.js';
import { mcpManager, parseStdioArgs } from '../services/mcp.js';
import { fetchUpstreamModels, normalizeReasoningEffort } from '../services/upstream.js';
import { buildUpstreamUrls, normalizeMcpEndpoint } from '../services/urlHelper.js';
import { requireSameOriginAndCsrf, requireWebAuth } from './middleware.js';

const router = express.Router();
router.use(requireWebAuth, requireSameOriginAndCsrf);

const genId = (prefix) => `${prefix}_${crypto.randomBytes(8).toString('base64url')}`;

function listProvidersDto(db = getDb()) {
  const providers = db.prepare('SELECT * FROM providers ORDER BY created_at ASC').all();
  const models = db.prepare('SELECT * FROM models ORDER BY created_at ASC').all();
  const byProvider = new Map();
  for (const m of models) {
    if (!byProvider.has(m.provider_id)) byProvider.set(m.provider_id, []);
    byProvider.get(m.provider_id).push({
      id: m.id,
      providerId: m.provider_id,
      modelId: m.model_id,
      displayName: m.display_name,
      supportsVision: Boolean(m.supports_vision),
      supportsTools: Boolean(m.supports_tools),
      supportsReasoning: m.supports_reasoning !== 0,
    });
  }
  return providers.map((p) => {
    const urls = buildUpstreamUrls(p.base_url);
    return {
      id: p.id,
      name: p.name,
      baseUrl: p.base_url,
      responsesUrl: urls?.responsesUrl || '',
      modelsUrl: urls?.modelsUrl || '',
      isPlainHttp: urls?.isPlainHttp || false,
      hasKey: Boolean(p.has_key),
      models: byProvider.get(p.id) || [],
    };
  });
}

function listServicesDto(db = getDb()) {
  const services = db.prepare('SELECT * FROM mcp_services ORDER BY created_at ASC').all();
  const tools = db.prepare('SELECT * FROM mcp_tools ORDER BY tool_name ASC').all();
  const byService = new Map();
  for (const t of tools) {
    if (!byService.has(t.service_id)) byService.set(t.service_id, []);
    byService.get(t.service_id).push({
      id: t.id,
      serviceId: t.service_id,
      toolName: t.tool_name,
      description: t.description,
      inputSchema: t.input_schema_json,
      enabled: t.enabled !== 0,
    });
  }
  return services.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    endpoint: s.endpoint,
    hasAuth: Boolean(s.has_auth),
    cmd: s.cmd,
    args: parseStdioArgs(s.args_json),
    hasEnv: Boolean(s.has_env),
    enabled: Boolean(s.enabled),
    tools: byService.get(s.id) || [],
  }));
}

function listAgentsDto(db = getDb()) {
  const agents = db.prepare('SELECT * FROM agents ORDER BY created_at ASC').all();
  const grants = db.prepare('SELECT agent_id, tool_id FROM agent_tools').all();
  const byAgent = new Map();
  for (const g of grants) {
    if (!byAgent.has(g.agent_id)) byAgent.set(g.agent_id, []);
    byAgent.get(g.agent_id).push(g.tool_id);
  }
  return agents.map((a) => ({
    id: a.id,
    name: a.name,
    icon: a.icon || 'bot',
    prompt: a.prompt,
    providerId: a.provider_id,
    modelId: a.model_id,
    reasoningEffort: a.reasoning_effort || '',
    webPolicy: a.web_policy,
    workspacePermission: a.workspace_permission,
    siriPolicy: a.siri_policy,
    allowedToolIds: byAgent.get(a.id) || [],
  }));
}

function isModelUsed(providerId, modelId, db = getDb()) {
  const inAgents = db
    .prepare('SELECT 1 FROM agents WHERE provider_id = ? AND model_id = ? LIMIT 1')
    .get(providerId, modelId);
  if (inAgents) return true;
  const inConvs = db
    .prepare(
      'SELECT 1 FROM conversations WHERE provider_id = ? AND model_id = ? AND agent_id IS NOT NULL AND deleted_at IS NULL LIMIT 1',
    )
    .get(providerId, modelId);
  if (inConvs) return true;
  const auxP = getSetting('aux_provider_id', '', db);
  const auxM = getSetting('aux_model_id', '', db);
  return auxP === providerId && auxM === modelId;
}

/**
 * 一次性拉取全部非敏感设置快照
 */
router.get('/bootstrap', (_req, res) => {
  const db = getDb();
  res.json({
    providers: listProvidersDto(db),
    agents: listAgentsDto(db),
    services: listServicesDto(db),
    bindings: {
      webDefaultAgentId: getSetting('web_default_agent_id', '', db),
      siriAgentId: getSetting('siri_agent_id', '', db),
      auxProviderId: getSetting('aux_provider_id', '', db),
      auxModelId: getSetting('aux_model_id', '', db),
    },
    security: {
      passwordInitialized: Boolean(getSetting('access_password_hash', '', db)),
      tokenConfigured: Boolean(getSetting('script_token_hash', '', db)),
      tokenCreatedAt: Number(getSetting('script_token_created_at', '0', db)) || null,
    },
  });
});

// ================= 上游与模型 =================

router.post('/providers/fetch-models', async (req, res) => {
  const rawUrl = String(req.body?.baseUrl || '').trim();
  const urls = buildUpstreamUrls(rawUrl);
  if (!urls) {
    res.status(400).json({ error: '请输入有效的 HTTP(S) 基础地址，不含账号密码、查询串或片段' });
    return;
  }
  let apiKeyPlain = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  let providerName = '';
  if (req.body?.providerId) {
    const existing = getDb()
      .prepare('SELECT name, api_key_enc FROM providers WHERE id = ?')
      .get(String(req.body.providerId));
    if (existing?.name) providerName = existing.name;
    if (!apiKeyPlain && existing?.api_key_enc) {
      apiKeyPlain = decryptSecret(existing.api_key_enc);
    }
  }
  try {
    const result = await fetchUpstreamModels(urls.baseUrl, apiKeyPlain, {
      entry: 'settings',
      providerId: req.body?.providerId ? String(req.body.providerId) : '',
      providerName,
    });
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err?.message || '拉取模型列表失败，现有配置已保留' });
  }
});

router.post('/providers', (req, res) => {
  saveProvider(req, res, null);
});

router.put('/providers/:id', (req, res) => {
  saveProvider(req, res, req.params.id);
});

function saveProvider(req, res, id) {
  const db = getDb();
  const name = String(req.body?.name || '').trim();
  const urls = buildUpstreamUrls(req.body?.baseUrl);
  if (!name) {
    res.status(400).json({ error: '请输入上游名称' });
    return;
  }
  if (!urls) {
    res.status(400).json({ error: '请输入有效的 HTTP(S) 地址，不含账号、密码、查询串或片段' });
    return;
  }

  const rawModels = Array.isArray(req.body?.models) ? req.body.models : [];
  const seenIds = new Set();
  const cleanModels = [];
  for (const m of rawModels) {
    const modelId = String(m?.modelId || '').trim();
    if (!modelId) {
      res.status(400).json({ error: '模型 ID 不能为空' });
      return;
    }
    if (seenIds.has(modelId)) {
      res.status(400).json({ error: `同一上游内模型 ID 重复：${modelId}` });
      return;
    }
    seenIds.add(modelId);
    cleanModels.push({
      id: m?.id || genId('md'),
      modelId,
      displayName: String(m?.displayName || modelId).trim() || modelId,
      supportsVision: Boolean(m?.supportsVision),
      supportsTools: Boolean(m?.supportsTools),
      supportsReasoning: m?.supportsReasoning !== false,
    });
  }

  const existing = id ? db.prepare('SELECT * FROM providers WHERE id = ?').get(id) : null;
  if (id && !existing) {
    res.status(404).json({ error: '上游不存在' });
    return;
  }

  // 若移除已有模型，校验是否仍被助手/会话/辅助模型引用
  if (existing) {
    const oldModels = db.prepare('SELECT model_id FROM models WHERE provider_id = ?').all(id);
    for (const old of oldModels) {
      if (!seenIds.has(old.model_id) && isModelUsed(id, old.model_id, db)) {
        res.status(409).json({
          error: `模型「${old.model_id}」正在使用中，请先更换助手、辅助模型或活跃会话的模型`,
        });
        return;
      }
    }
  }

  const clearKey = Boolean(req.body?.clearApiKey);
  const incomingKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  const replaceKey = Boolean(req.body?.replaceApiKey);
  let apiKeyEnc = existing?.api_key_enc || '';
  let hasKey = existing ? existing.has_key : 0;
  if (clearKey || (replaceKey && !incomingKey)) {
    apiKeyEnc = '';
    hasKey = 0;
  } else if (incomingKey) {
    apiKeyEnc = encryptSecret(incomingKey);
    hasKey = 1;
  }

  const providerId = id || genId('prv');
  const now = Date.now();
  runTransaction((tx) => {
    if (existing) {
      tx.prepare(
        `UPDATE providers SET name = ?, base_url = ?, api_key_enc = ?, has_key = ?, updated_at = ?
         WHERE id = ?`,
      ).run(name, urls.baseUrl, apiKeyEnc, hasKey, now, providerId);
    } else {
      tx.prepare(
        `INSERT INTO providers(id, name, base_url, api_key_enc, has_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(providerId, name, urls.baseUrl, apiKeyEnc, hasKey, now, now);
    }

    const oldMap = new Map(
      tx
        .prepare('SELECT id, model_id FROM models WHERE provider_id = ?')
        .all(providerId)
        .map((r) => [r.model_id, r.id]),
    );
    // 删掉已移除的模型
    for (const [oldModelId, oldPk] of oldMap) {
      if (!seenIds.has(oldModelId)) {
        tx.prepare('DELETE FROM models WHERE id = ?').run(oldPk);
      }
    }
    // 新增或更新模型
    for (const m of cleanModels) {
      const existingPk = oldMap.get(m.modelId);
      if (existingPk) {
        tx.prepare(
          `UPDATE models SET display_name = ?, supports_vision = ?, supports_tools = ?, supports_reasoning = ? WHERE id = ?`,
        ).run(
          m.displayName,
          m.supportsVision ? 1 : 0,
          m.supportsTools ? 1 : 0,
          m.supportsReasoning ? 1 : 0,
          existingPk,
        );
      } else {
        tx.prepare(
          `INSERT INTO models(id, provider_id, model_id, display_name, supports_vision, supports_tools, supports_reasoning, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          genId('md'),
          providerId,
          m.modelId,
          m.displayName,
          m.supportsVision ? 1 : 0,
          m.supportsTools ? 1 : 0,
          m.supportsReasoning ? 1 : 0,
          now,
        );
      }
    }
  }, db);

  res.json({ ok: true, id: providerId, providers: listProvidersDto(db) });
}

router.get('/providers/:id/secret', (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const row = getDb()
    .prepare('SELECT api_key_enc, has_key FROM providers WHERE id = ?')
    .get(req.params.id);
  if (!row) {
    res.status(404).json({ error: '上游不存在' });
    return;
  }
  const apiKey = row.has_key && row.api_key_enc ? decryptSecret(row.api_key_enc) : '';
  res.json({ apiKey });
});

router.delete('/providers/:id', (req, res) => {
  const db = getDb();
  const providerId = req.params.id;
  const existing = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
  if (!existing) {
    res.status(404).json({ error: '上游不存在' });
    return;
  }
  const models = db.prepare('SELECT model_id FROM models WHERE provider_id = ?').all(providerId);
  for (const m of models) {
    if (isModelUsed(providerId, m.model_id, db)) {
      res.status(409).json({
        error: '该上游仍有模型正在被助手、辅助模型或活跃会话使用，请先解除绑定',
      });
      return;
    }
  }
  db.prepare('DELETE FROM providers WHERE id = ?').run(providerId);
  res.json({ ok: true, providers: listProvidersDto(db) });
});

// ================= 助手与双入口绑定 =================

router.post('/agents', (req, res) => {
  saveAgent(req, res, null);
});

router.put('/agents/:id', (req, res) => {
  saveAgent(req, res, req.params.id);
});

function saveAgent(req, res, id) {
  const db = getDb();
  const name = String(req.body?.name || '').trim();
  const prompt = String(req.body?.prompt || '').trim();
  const icon = String(req.body?.icon || 'bot').trim() || 'bot';
  const providerId = String(req.body?.providerId || '').trim();
  const modelId = String(req.body?.modelId || '').trim();
  const reasoningEffort = normalizeReasoningEffort(req.body?.reasoningEffort);
  const webPolicy = req.body?.webPolicy === 'auto' ? 'auto' : 'manual';
  const siriPolicy = req.body?.siriPolicy === 'auto' ? 'auto' : 'manual';
  const allowedToolIds = Array.isArray(req.body?.allowedToolIds)
    ? [...new Set(req.body.allowedToolIds.map(String))]
    : [];

  if (!name) {
    res.status(400).json({ error: '请输入助手名称' });
    return;
  }
  if (!prompt) {
    res.status(400).json({ error: '请填写提示词' });
    return;
  }
  const validModel = db
    .prepare('SELECT 1 FROM models WHERE provider_id = ? AND model_id = ?')
    .get(providerId, modelId);
  if (!validModel) {
    res.status(400).json({ error: '请选择可用的默认模型' });
    return;
  }

  const existing = id ? db.prepare('SELECT * FROM agents WHERE id = ?').get(id) : null;
  if (id && !existing) {
    res.status(404).json({ error: '助手不存在' });
    return;
  }

  const agentId = id || genId('ag');
  const now = Date.now();
  runTransaction((tx) => {
    if (existing) {
      tx.prepare(
        `UPDATE agents SET name = ?, icon = ?, prompt = ?, provider_id = ?, model_id = ?, reasoning_effort = ?, web_policy = ?, siri_policy = ?, updated_at = ?
         WHERE id = ?`,
      ).run(name, icon, prompt, providerId, modelId, reasoningEffort, webPolicy, siriPolicy, now, agentId);
    } else {
      tx.prepare(
        `INSERT INTO agents(id, name, icon, prompt, provider_id, model_id, reasoning_effort, web_policy, siri_policy, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(agentId, name, icon, prompt, providerId, modelId, reasoningEffort, webPolicy, siriPolicy, now, now);
    }

    if (['off', 'read', 'write'].includes(req.body.workspacePermission)) {
      tx.prepare('UPDATE agents SET workspace_permission=? WHERE id=?').run(req.body.workspacePermission, agentId);
    }

    // 重建工具授权列表（仅接受真实存在的 tool_id）
    tx.prepare('DELETE FROM agent_tools WHERE agent_id = ?').run(agentId);
    const checkTool = tx.prepare('SELECT id FROM mcp_tools WHERE id = ?');
    const insertGrant = tx.prepare('INSERT OR IGNORE INTO agent_tools(agent_id, tool_id) VALUES (?, ?)');
    for (const toolId of allowedToolIds) {
      if (checkTool.get(toolId)) {
        insertGrant.run(agentId, toolId);
      }
    }
  }, db);

  // 工具授权变更后，立即检查使失去授权的待确认调用失效
  expirePendingToolCalls();
  res.json({ ok: true, id: agentId, agents: listAgentsDto(db) });
}

router.delete('/agents/:id', (req, res) => {
  const result = deleteAgentAtomically(req.params.id);
  if (!result) {
    res.status(404).json({ error: '助手不存在' });
    return;
  }
  const db = getDb();
  res.json({
    ok: true,
    ...result,
    agents: listAgentsDto(db),
    bindings: {
      webDefaultAgentId: getSetting('web_default_agent_id', '', db),
      siriAgentId: getSetting('siri_agent_id', '', db),
      auxProviderId: getSetting('aux_provider_id', '', db),
      auxModelId: getSetting('aux_model_id', '', db),
    },
  });
});

router.put('/bindings', (req, res) => {
  const db = getDb();
  const body = req.body || {};

  if ('webDefaultAgentId' in body) {
    const val = String(body.webDefaultAgentId || '').trim();
    if (!val) {
      deleteSetting('web_default_agent_id', db);
    } else if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(val)) {
      res.status(400).json({ error: '指定的网页默认助手不存在' });
      return;
    } else {
      setSetting('web_default_agent_id', val, db);
    }
  }

  if ('siriAgentId' in body) {
    const val = String(body.siriAgentId || '').trim();
    if (!val) {
      deleteSetting('siri_agent_id', db);
    } else if (!db.prepare('SELECT 1 FROM agents WHERE id = ?').get(val)) {
      res.status(400).json({ error: '指定的 Siri 助手不存在' });
      return;
    } else {
      setSetting('siri_agent_id', val, db);
    }
  }

  if ('auxProviderId' in body || 'auxModelId' in body) {
    const pId = String(body.auxProviderId || '').trim();
    const mId = String(body.auxModelId || '').trim();
    if (!pId || !mId) {
      deleteSetting('aux_provider_id', db);
      deleteSetting('aux_model_id', db);
    } else if (
      !db.prepare('SELECT 1 FROM models WHERE provider_id = ? AND model_id = ?').get(pId, mId)
    ) {
      res.status(400).json({ error: '所选辅助模型不可用' });
      return;
    } else {
      setSetting('aux_provider_id', pId, db);
      setSetting('aux_model_id', mId, db);
    }
  }

  res.json({
    ok: true,
    bindings: {
      webDefaultAgentId: getSetting('web_default_agent_id', '', db),
      siriAgentId: getSetting('siri_agent_id', '', db),
      auxProviderId: getSetting('aux_provider_id', '', db),
      auxModelId: getSetting('aux_model_id', '', db),
    },
  });
});

// ================= MCP 服务管理 =================

/**
 * 复用：同步某个 MCP 服务已发现的工具列表（保留已有工具主键与授权，不自动授权新工具）
 */
function syncDiscoveredTools(tx, serviceId, discovered, now = Date.now()) {
  const existingRows = tx
    .prepare('SELECT id, tool_name FROM mcp_tools WHERE service_id = ?')
    .all(serviceId);
  const oldMap = new Map(existingRows.map((r) => [r.tool_name, r.id]));
  const seen = new Set();

  for (const tool of discovered) {
    const toolName = String(tool?.name || tool?.toolName || '').trim();
    if (!toolName || seen.has(toolName)) continue;
    seen.add(toolName);
    const description = String(tool?.description || '').slice(0, 500);
    let schemaObj = tool?.inputSchema || { type: 'object', properties: {} };
    if (typeof schemaObj === 'string') {
      try {
        schemaObj = JSON.parse(schemaObj);
      } catch {
        schemaObj = { type: 'object', properties: {} };
      }
    }
    const schemaJson = JSON.stringify(schemaObj);
    const existingId = oldMap.get(toolName);
    if (existingId) {
      tx.prepare(
        'UPDATE mcp_tools SET description = ?, input_schema_json = ?, updated_at = ? WHERE id = ?',
      ).run(description, schemaJson, now, existingId);
    } else {
      tx.prepare(
        `INSERT INTO mcp_tools(id, service_id, tool_name, description, input_schema_json, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
      ).run(genId('tl'), serviceId, toolName, description, schemaJson, now);
    }
  }
  for (const [oldName, oldId] of oldMap) {
    if (!seen.has(oldName)) {
      tx.prepare('DELETE FROM mcp_tools WHERE id = ?').run(oldId);
    }
  }
}

/**
 * 校验并构建用于临时测试/探测的 MCP 服务对象（不写入数据库）
 */
function buildTempMcpService(body, db = getDb()) {
  const kind = body?.kind === 'stdio' ? 'stdio' : 'http';
  const existing = body?.id
    ? db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(String(body.id))
    : null;

  let endpoint = '';
  let cmd = '';
  let argsArr = [];
  if (kind === 'http') {
    endpoint = normalizeMcpEndpoint(body?.endpoint);
    if (!endpoint) {
      return { error: '请输入有效的 HTTP(S) 完整 MCP 端点' };
    }
  } else {
    cmd = String(body?.cmd || '').trim();
    if (!cmd) {
      return { error: '请输入可执行程序名称或路径' };
    }
    if (Array.isArray(body?.args)) {
      argsArr = body.args.map((s) => String(s)).filter((s) => s.length > 0);
    } else if (typeof body?.args === 'string') {
      argsArr = body.args.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    }
  }

  let authEnc = existing?.auth_enc || '';
  const incomingAuth = typeof body?.auth === 'string' ? body.auth.trim() : '';
  if (body?.replaceAuth && !incomingAuth) {
    authEnc = '';
  } else if (incomingAuth) {
    authEnc = encryptSecret(incomingAuth);
  }

  let envEnc = existing?.env_enc || '';
  const envText = typeof body?.env === 'string' ? body.env.trim() : '';
  if (kind === 'stdio' && envText) {
    for (const line of envText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) {
        return { error: '环境变量请按每行 KEY=VALUE 格式填写' };
      }
    }
    envEnc = encryptSecret(envText);
  } else if (body?.replaceEnv && !envText) {
    envEnc = '';
  }

  return {
    service: {
      id: existing?.id || 'tmp_mcp',
      kind,
      endpoint: kind === 'http' ? endpoint : '',
      auth_enc: kind === 'http' ? authEnc : '',
      cmd: kind === 'stdio' ? cmd : '',
      args_json: kind === 'stdio' ? JSON.stringify(argsArr) : '[]',
      env_enc: kind === 'stdio' ? envEnc : '',
    },
  };
}

router.post('/mcp/test-draft', async (req, res) => {
  const built = buildTempMcpService(req.body || {});
  if (built.error) {
    res.status(400).json({ error: built.error });
    return;
  }
  try {
    const result = await mcpManager.testTemporary(built.service);
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err?.message || '连接 MCP 服务失败' });
  }
});

router.post('/mcp/discover-draft', async (req, res) => {
  const built = buildTempMcpService(req.body || {});
  if (built.error) {
    res.status(400).json({ error: built.error });
    return;
  }
  try {
    const discovered = await mcpManager.discoverTemporary(built.service);
    const tools = discovered
      .map((t) => ({
        name: String(t?.name || '').trim(),
        description: String(t?.description || '').slice(0, 500),
        inputSchema: t?.inputSchema || { type: 'object', properties: {} },
      }))
      .filter((t) => t.name);
    res.json({ ok: true, count: tools.length, tools });
  } catch (err) {
    res.status(502).json({ error: err?.message || '探测工具失败' });
  }
});

router.post('/mcp', (req, res) => {
  saveMcpService(req, res, null);
});

router.put('/mcp/:id', (req, res) => {
  saveMcpService(req, res, req.params.id);
});

function saveMcpService(req, res, id) {
  const db = getDb();
  const name = String(req.body?.name || '').trim();
  const kind = req.body?.kind === 'stdio' ? 'stdio' : 'http';
  const enabled = req.body?.enabled !== false;

  if (!name) {
    res.status(400).json({ error: '请输入 MCP 服务名称' });
    return;
  }

  let endpoint = '';
  let cmd = '';
  let argsArr = [];
  if (kind === 'http') {
    endpoint = normalizeMcpEndpoint(req.body?.endpoint);
    if (!endpoint) {
      res.status(400).json({ error: '请输入有效的 HTTP(S) 完整 MCP 端点' });
      return;
    }
  } else {
    cmd = String(req.body?.cmd || '').trim();
    if (!cmd) {
      res.status(400).json({ error: '请输入可执行程序名称或路径' });
      return;
    }
    const rawArgs = req.body?.args;
    if (Array.isArray(rawArgs)) {
      argsArr = rawArgs.map((s) => String(s)).filter((s) => s.length > 0);
    } else if (typeof rawArgs === 'string') {
      argsArr = rawArgs
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  const envText = typeof req.body?.env === 'string' ? req.body.env.trim() : '';
  if (kind === 'stdio' && envText) {
    const lines = envText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) {
        res.status(400).json({ error: '环境变量请按每行 KEY=VALUE 格式填写' });
        return;
      }
    }
  }

  const existing = id ? db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(id) : null;
  if (id && !existing) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }

  let authEnc = existing?.auth_enc || '';
  let hasAuth = existing ? existing.has_auth : 0;
  const incomingAuth = typeof req.body?.auth === 'string' ? req.body.auth.trim() : '';
  if (req.body?.clearAuth || (req.body?.replaceAuth && !incomingAuth)) {
    authEnc = '';
    hasAuth = 0;
  } else if (incomingAuth) {
    authEnc = encryptSecret(incomingAuth);
    hasAuth = 1;
  }

  let envEnc = existing?.env_enc || '';
  let hasEnv = existing ? existing.has_env : 0;
  if (req.body?.clearEnv || (req.body?.replaceEnv && !envText)) {
    envEnc = '';
    hasEnv = 0;
  } else if (kind === 'stdio' && envText) {
    envEnc = encryptSecret(envText);
    hasEnv = 1;
  }

  const argsJson = JSON.stringify(argsArr);
  const endpointChanged =
    existing &&
    (existing.kind !== kind ||
      (kind === 'http'
        ? existing.endpoint !== endpoint
        : existing.cmd !== cmd || existing.args_json !== argsJson));

  const serviceId = id || genId('mcp');
  const now = Date.now();
  runTransaction((tx) => {
    if (existing) {
      tx.prepare(
        `UPDATE mcp_services SET name = ?, kind = ?, endpoint = ?, auth_enc = ?, has_auth = ?, cmd = ?, args_json = ?, env_enc = ?, has_env = ?, enabled = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        name,
        kind,
        kind === 'http' ? endpoint : '',
        kind === 'http' ? authEnc : '',
        kind === 'http' ? hasAuth : 0,
        kind === 'stdio' ? cmd : '',
        kind === 'stdio' ? argsJson : '[]',
        kind === 'stdio' ? envEnc : '',
        kind === 'stdio' ? hasEnv : 0,
        enabled ? 1 : 0,
        now,
        serviceId,
      );
      if (endpointChanged) {
        // 切换目标端点或命令后，清理旧工具与助手授权
        tx.prepare('DELETE FROM mcp_tools WHERE service_id = ?').run(serviceId);
      }
    } else {
      tx.prepare(
        `INSERT INTO mcp_services(id, name, kind, endpoint, auth_enc, has_auth, cmd, args_json, env_enc, has_env, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        serviceId,
        name,
        kind,
        kind === 'http' ? endpoint : '',
        kind === 'http' ? authEnc : '',
        kind === 'http' ? hasAuth : 0,
        kind === 'stdio' ? cmd : '',
        kind === 'stdio' ? argsJson : '[]',
        kind === 'stdio' ? envEnc : '',
        kind === 'stdio' ? hasEnv : 0,
        enabled ? 1 : 0,
        now,
        now,
      );
    }

    // 若添加/编辑弹窗内已经探测到工具，直接一并落盘（不自动授权给助手）
    if (Array.isArray(req.body?.discoveredTools)) {
      syncDiscoveredTools(tx, serviceId, req.body.discoveredTools, now);
    }
  }, db);

  // 停用或重配时释放原 stdio 受管子进程
  if (id && (!enabled || endpointChanged || req.body?.env || req.body?.clearEnv)) {
    mcpManager.disposeService(serviceId);
  }
  expirePendingToolCalls();

  res.json({
    ok: true,
    id: serviceId,
    endpointChanged: Boolean(endpointChanged),
    services: listServicesDto(db),
    agents: listAgentsDto(db),
  });
}

router.post('/mcp/:id/toggle', (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(req.params.id);
  if (!s) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }
  const next = s.enabled ? 0 : 1;
  db.prepare('UPDATE mcp_services SET enabled = ?, updated_at = ? WHERE id = ?').run(
    next,
    Date.now(),
    s.id,
  );
  if (!next) {
    mcpManager.disposeService(s.id);
  }
  expirePendingToolCalls();
  res.json({ ok: true, enabled: Boolean(next), services: listServicesDto(db) });
});

/**
 * 切换或显式设置某个 MCP 服务下单个工具的启用/禁用状态
 */
router.post('/mcp/:id/tools/:toolId/toggle', (req, res) => {
  const db = getDb();
  const tool = db
    .prepare('SELECT * FROM mcp_tools WHERE id = ? AND service_id = ?')
    .get(req.params.toolId, req.params.id);
  if (!tool) {
    res.status(404).json({ error: 'MCP 工具不存在' });
    return;
  }
  const next =
    typeof req.body?.enabled === 'boolean'
      ? req.body.enabled
        ? 1
        : 0
      : tool.enabled === 0
        ? 1
        : 0;
  db.prepare('UPDATE mcp_tools SET enabled = ?, updated_at = ? WHERE id = ?').run(
    next,
    Date.now(),
    tool.id,
  );
  // 禁用工具后立即让相关待确认操作失效
  expirePendingToolCalls();
  res.json({ ok: true, enabled: Boolean(next), services: listServicesDto(db) });
});

/**
 * 批量启用/禁用某个 MCP 服务下的全部或指定工具（用于全选复选框，兼容过滤后全选）
 */
router.put('/mcp/:id/tools/enabled', (req, res) => {
  const db = getDb();
  const service = db.prepare('SELECT id FROM mcp_services WHERE id = ?').get(req.params.id);
  if (!service) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }
  const next = req.body?.enabled ? 1 : 0;
  const now = Date.now();
  const toolIds = Array.isArray(req.body?.toolIds)
    ? [...new Set(req.body.toolIds.map(String).filter(Boolean))]
    : null;

  if (toolIds !== null) {
    if (toolIds.length > 0) {
      const stmt = db.prepare(
        'UPDATE mcp_tools SET enabled = ?, updated_at = ? WHERE service_id = ? AND id = ?',
      );
      runTransaction(() => {
        for (const tid of toolIds) {
          stmt.run(next, now, service.id, tid);
        }
      }, db);
    }
  } else {
    db.prepare('UPDATE mcp_tools SET enabled = ?, updated_at = ? WHERE service_id = ?').run(
      next,
      now,
      service.id,
    );
  }
  expirePendingToolCalls();
  res.json({ ok: true, enabled: Boolean(next), services: listServicesDto(db) });
});

router.post('/mcp/:id/test', async (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(req.params.id);
  if (!s) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }
  if (!s.enabled) {
    res.status(400).json({ error: '服务已停用，请先启用' });
    return;
  }
  try {
    const result = await mcpManager.testConnection(s);
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err?.message || '连接 MCP 服务失败' });
  }
});

router.post('/mcp/:id/discover', async (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(req.params.id);
  if (!s) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }
  if (!s.enabled) {
    res.status(400).json({ error: '服务已停用，请先启用' });
    return;
  }
  try {
    const discovered = await mcpManager.discoverTools(s);
    const now = Date.now();
    // 发现工具不会自动授权给助手，同时保留仍存在的工具原主键与授权
    runTransaction((tx) => {
      syncDiscoveredTools(tx, s.id, discovered, now);
    }, db);

    expirePendingToolCalls();
    res.json({ ok: true, count: discovered.length, services: listServicesDto(db), agents: listAgentsDto(db) });
  } catch (err) {
    res.status(502).json({ error: err?.message || '发现工具失败' });
  }
});

router.get('/mcp/:id/secret', (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const row = getDb()
    .prepare('SELECT kind, auth_enc, has_auth, env_enc, has_env FROM mcp_services WHERE id = ?')
    .get(req.params.id);
  if (!row) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }
  const auth = row.kind === 'http' && row.has_auth && row.auth_enc ? decryptSecret(row.auth_enc) : '';
  const env = row.kind === 'stdio' && row.has_env && row.env_enc ? decryptSecret(row.env_enc) : '';
  res.json({ auth, env });
});

router.delete('/mcp/:id', (req, res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM mcp_services WHERE id = ?').get(req.params.id);
  if (!s) {
    res.status(404).json({ error: 'MCP 服务不存在' });
    return;
  }
  mcpManager.disposeService(s.id);
  db.prepare('DELETE FROM mcp_services WHERE id = ?').run(s.id);
  expirePendingToolCalls();
  res.json({ ok: true, services: listServicesDto(db), agents: listAgentsDto(db) });
});

export default router;

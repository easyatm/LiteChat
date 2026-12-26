import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { config } from '../server/config.js';
import { createLiteChatServer } from '../server/index.js';
import { getDb } from '../server/db.js';
import { formatToolData, previewToolArgs, splitAssistantReply } from '../web/src/lib/toolCalls.js';
import { resetMasterKeyCache } from '../server/security/auth.js';

/**
 * 启动模拟上游（OpenAI Responses API + MCP Streamable HTTP）
 */
async function startMockServices() {
  let toolExecCount = 0;
  let lastResponsesRequest = null;
  let auxCallCount = 0;
  let nextAuxDecision = 'unclear';
  const hitPaths = [];

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : {};
    hitPaths.push(`${req.method} ${req.url}`);

    // 模拟 GET /v1/models
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-demo' }, { id: 'aux-judge' }] }));
      return;
    }

    // 模拟 POST /v1/responses
    if (req.method === 'POST' && req.url === '/v1/responses') {
      lastResponsesRequest = body;

      // 辅助意图判断模型请求（必须不含任何工具）
      if (body.model === 'aux-judge') {
        auxCallCount += 1;
        assert.equal(body.tools, undefined, '辅助模型绝不能收到工具定义');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `resp_aux_${auxCallCount}`,
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: JSON.stringify({ decision: nextAuxDecision }) }],
              },
            ],
            usage: {
              input_tokens: 999,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: 99,
              output_tokens_details: { reasoning_tokens: 0 },
            },
          }),
        );
        return;
      }

      // 主对话：如果已回传 function_call_output，则返回最终文本
      const hasToolOutput = Array.isArray(body.input) && body.input.some((it) => it.type === 'function_call_output');
      const needsTool =
        !hasToolOutput &&
        Array.isArray(body.tools) &&
        body.tools.length > 0 &&
        JSON.stringify(body.input).includes('创建提醒');

      if (needsTool && body.stream) {
        const before = '我来安排📅。';
        const after = '正在核对。';
        const message = (text) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
        const output = [
          message(before),
          { type: 'function_call', call_id: 'call_web', name: body.tools[0].name, arguments: '{"title":"周会"}' },
          message(after),
        ];
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const delta of [before, after]) {
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ delta })}\n\n`);
        }
        res.end(`event: response.completed\ndata: ${JSON.stringify({ response: { id: 'resp_web', output } })}\n\n`);
        return;
      }

      if (needsTool) {
        const toolName = body.tools[0].name;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp_fc_1',
            status: 'completed',
            output: [
              {
                type: 'function_call',
                id: 'fc_item_1',
                call_id: 'call_abc_1',
                name: toolName,
                arguments: JSON.stringify({ title: '周会' }),
              },
            ],
            usage: {
              input_tokens: 1200,
              input_tokens_details: { cached_tokens: 800 },
              output_tokens: 100,
              output_tokens_details: { reasoning_tokens: 20 },
            },
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: hasToolOutput ? 'resp_final_after_tool' : `resp_plain_${hitPaths.length}`,
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'output_text',
                  text: hasToolOutput ? '已按你的要求完成提醒处理。' : '你好，我是模拟助手回复。',
                },
              ],
            },
          ],
          usage: {
            input_tokens: 500,
            input_tokens_details: { cached_tokens: 100 },
            output_tokens: 60,
            output_tokens_details: { reasoning_tokens: 10 },
          },
        }),
      );
      return;
    }

    // 模拟远程 MCP Streamable HTTP 端点
    if (req.method === 'POST' && req.url === '/mcp') {
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess_1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'create_reminder',
                  description: '创建日程提醒',
                  inputSchema: {
                    type: 'object',
                    properties: { title: { type: 'string' } },
                    required: ['title'],
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === 'tools/call') {
        toolExecCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `已创建提醒：${body.params.arguments.title}` }] },
          }),
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const { port } = mockServer.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getToolExecCount: () => toolExecCount,
    getAuxCallCount: () => auxCallCount,
    setAuxDecision: (d) => {
      nextAuxDecision = d;
    },
    getHitPaths: () => hitPaths,
    getLastRequest: () => lastResponsesRequest,
    close: () => new Promise((resolve) => mockServer.close(resolve)),
  };
}

test('工具卡片保留首部、连续调用和多轮正文的先后顺序', () => {
  const toolCalls = [0, 0, 3].map((textOffset, i) => ({ id: `tc${i}`, textOffset }));
  const parts = splitAssistantReply({ text: '继续。完成。', toolCalls });
  assert.deepEqual(parts.map((part) => part.call?.id || part.text), ['tc0', 'tc1', '继续。', 'tc2', '完成。']);
});

test('MCP 参数预览保留零和布尔值，详情缩进 JSON，非 JSON 和截断内容保持原样', () => {
  assert.deepEqual(previewToolArgs({ query: '', count: 0, enabled: false }), [
    { key: 'count', value: '0' },
    { key: 'enabled', value: 'false' },
  ]);
  assert.equal(formatToolData('[{"state":"15.4"}]'), '[\n  {\n    "state": "15.4"\n  }\n]');
  for (const raw of ['第一行\n<第二行>', '{"state":…（结果已截断）']) assert.equal(formatToolData(raw), raw);
});

test('端到端：鉴权隔离、双入口助手绑定、删除只读、Siri 纯文本确认与请求去重', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-e2e-'));
  const origWorkspaces = config.workspacesDir;
  const origDrafts = config.draftsDir;
  const origMasterPath = config.masterKeyPath;
  config.workspacesDir = path.join(tmpDir, 'workspaces');
  config.draftsDir = path.join(tmpDir, 'drafts');
  config.masterKeyPath = path.join(tmpDir, '.master.key');
  resetMasterKeyCache();

  const mock = await startMockServices();
  const serverObj = createLiteChatServer({ dbPath: path.join(tmpDir, 'e2e.sqlite') });
  await new Promise((resolve) => serverObj.httpServer.listen(0, '127.0.0.1', resolve));
  const port = serverObj.httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. 本机回环无代理头直连允许免登录访问
    const lanChats = await fetch(`${base}/api/chats`);
    assert.equal(lanChats.status, 200);

    // 经代理访问（带代理标记头）必须认证
    const proxyHeaders = { 'X-LiteChat-Proxy': '1', 'X-Real-IP': '203.0.113.10' };
    const unauthChats = await fetch(`${base}/api/chats`, { headers: proxyHeaders });
    assert.equal(unauthChats.status, 401);

    // 未认证代理 WebSocket 握手必须被拒绝
    const wsRejected = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: proxyHeaders });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(401));
    });
    assert.equal(wsRejected, 401);

    // 未设置密码时，外部代理登录被拒绝
    const loginBeforeInit = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', 'X-LiteChat-Request': '1' },
      body: JSON.stringify({ password: 'anypassword' }),
    });
    assert.equal(loginBeforeInit.status, 403);

    // 初始化测试环境（直接写入 DB 设置密码与脚本 Token，模拟内网首次配置完成）
    const { hashPassword, hashToken } = await import('../server/security/auth.js');
    const { setSetting } = await import('../server/db.js');
    setSetting('access_password_hash', await hashPassword('TestPass#2026'));
    const rawScriptToken = 'lcs_integration_token_abc';
    setSetting('script_token_hash', hashToken(rawScriptToken));

    // 代理入口：脚本 Token 不能访问网页文件或设置接口
    const tokenOnFiles = await fetch(`${base}/api/files`, {
      headers: { ...proxyHeaders, Authorization: `Bearer ${rawScriptToken}` },
    });
    assert.equal(tokenOnFiles.status, 401);

    // 通过代理入口登录网页取得 Cookie + CSRF Token
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', 'X-LiteChat-Request': '1' },
      body: JSON.stringify({ password: 'TestPass#2026' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    const cookieHeader = loginRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const authHeaders = {
      ...proxyHeaders,
      Cookie: cookieHeader,
      'Content-Type': 'application/json',
      'X-LiteChat-Request': '1',
      'X-CSRF-Token': loginData.csrfToken,
    };

    // 2. 配置上游（带 /v1 前缀）、发现模型、配置 MCP 服务并发现工具
    const provRes = await fetch(`${base}/api/settings/providers`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: '本地模拟',
        baseUrl: `${mock.baseUrl}/v1/`,
        apiKey: 'sk-test-secret',
        models: [
          { modelId: 'gpt-demo', supportsVision: true, supportsTools: true },
          { modelId: 'aux-judge', supportsVision: false, supportsTools: false },
        ],
      }),
    }).then((r) => r.json());
    const providerId = provRes.id;

    // 校验返回的 bootstrap 绝不含密钥明文
    const bootStr = JSON.stringify(await fetch(`${base}/api/settings/bootstrap`, { headers: { Cookie: cookieHeader } }).then((r) => r.json()));
    assert.ok(!bootStr.includes('sk-test-secret'));

    // 校验受保护密钥查看接口：未认证/脚本 Token 被拒，合法网页认证可解密回显
    const secretUnauth = await fetch(`${base}/api/settings/providers/${providerId}/secret`, {
      headers: { ...proxyHeaders, Authorization: `Bearer ${rawScriptToken}` },
    });
    assert.equal(secretUnauth.status, 401);
    const secretOk = await fetch(`${base}/api/settings/providers/${providerId}/secret`, {
      headers: { ...proxyHeaders, Cookie: cookieHeader },
    });
    assert.equal(secretOk.status, 200);
    assert.equal(secretOk.headers.get('cache-control'), 'no-store, private');
    assert.equal((await secretOk.json()).apiKey, 'sk-test-secret');

    // 验证脚本 Token 生成后可通过网页受保护接口直接读取，但脚本 Token 本身无权访问
    const tokenReadUnauth = await fetch(`${base}/api/auth/token`, {
      headers: { ...proxyHeaders, Authorization: `Bearer ${rawScriptToken}` },
    });
    assert.equal(tokenReadUnauth.status, 401);
    const issued = await fetch(`${base}/api/auth/token`, {
      method: 'POST',
      headers: authHeaders,
    }).then((r) => r.json());
    assert.ok(issued.token);
    const tokenReadOk = await fetch(`${base}/api/auth/token`, {
      headers: { ...proxyHeaders, Cookie: cookieHeader },
    });
    assert.equal(tokenReadOk.status, 200);
    assert.equal(tokenReadOk.headers.get('cache-control'), 'no-store, private');
    assert.equal((await tokenReadOk.json()).token, issued.token);
    const activeScriptToken = issued.token;

    // 验证添加 MCP 前的草稿测试与工具探测（无需先落库，返回工具描述）
    const draftTest = await fetch(`${base}/api/settings/mcp/test-draft`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'http',
        endpoint: `${mock.baseUrl}/mcp`,
        auth: 'Bearer mcp-secret-token',
      }),
    }).then((r) => r.json());
    assert.equal(draftTest.ok, true);

    const draftDisc = await fetch(`${base}/api/settings/mcp/discover-draft`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'http',
        endpoint: `${mock.baseUrl}/mcp`,
        auth: 'Bearer mcp-secret-token',
      }),
    }).then((r) => r.json());
    assert.equal(draftDisc.count, 1);
    assert.equal(draftDisc.tools[0].description, '创建日程提醒');

    const mcpSave = await fetch(`${base}/api/settings/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: '提醒服务',
        kind: 'http',
        endpoint: `${mock.baseUrl}/mcp`,
        auth: 'Bearer mcp-secret-token',
        enabled: true,
        discoveredTools: draftDisc.tools,
      }),
    }).then((r) => r.json());
    const serviceId = mcpSave.id;
    assert.equal(mcpSave.services.find((s) => s.id === serviceId).tools[0].description, '创建日程提醒');
    const mcpSecretOk = await fetch(`${base}/api/settings/mcp/${serviceId}/secret`, {
      headers: { ...proxyHeaders, Cookie: cookieHeader },
    }).then((r) => r.json());
    assert.equal(mcpSecretOk.auth, 'Bearer mcp-secret-token');

    // 验证空密码 + replaceApiKey: true 可直接清空已保存密钥
    const clearProv = await fetch(`${base}/api/settings/providers/${providerId}`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        name: '本地模拟',
        baseUrl: `${mock.baseUrl}/v1/`,
        apiKey: '',
        replaceApiKey: true,
        models: [
          { modelId: 'gpt-demo', supportsVision: true, supportsTools: true },
          { modelId: 'aux-judge', supportsVision: false, supportsTools: false },
        ],
      }),
    }).then((r) => r.json());
    assert.equal(clearProv.providers.find((p) => p.id === providerId).hasKey, false);
    const clearedSecret = await fetch(`${base}/api/settings/providers/${providerId}/secret`, {
      headers: { ...proxyHeaders, Cookie: cookieHeader },
    }).then((r) => r.json());
    assert.equal(clearedSecret.apiKey, '');
    const disc = await fetch(`${base}/api/settings/mcp/${serviceId}/discover`, {
      method: 'POST',
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(disc.count, 1);
    const toolId = disc.services[0].tools[0].id;
    assert.equal(disc.services[0].tools[0].enabled, true);

    // 验证禁用单个 MCP 工具与重新启用
    const toggleOff = await fetch(`${base}/api/settings/mcp/${serviceId}/tools/${toolId}/toggle`, {
      method: 'POST',
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(toggleOff.enabled, false);
    assert.equal(toggleOff.services.find((s) => s.id === serviceId).tools[0].enabled, false);

    // 验证批量禁用与批量全选启用工具
    const bulkOff = await fetch(`${base}/api/settings/mcp/${serviceId}/tools/enabled`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    }).then((r) => r.json());
    assert.equal(bulkOff.services.find((s) => s.id === serviceId).tools[0].enabled, false);

    const bulkOn = await fetch(`${base}/api/settings/mcp/${serviceId}/tools/enabled`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json());
    assert.equal(bulkOn.services.find((s) => s.id === serviceId).tools[0].enabled, true);

    // 添加网页助手 A 与 Siri 助手 B（带默认思考深度）
    const agentA = await fetch(`${base}/api/settings/agents`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: '助手A',
        prompt: '网页助手',
        providerId,
        modelId: 'gpt-demo',
        reasoningEffort: 'high',
        webPolicy: 'auto',
        siriPolicy: 'manual',
        allowedToolIds: [],
      }),
    }).then((r) => r.json());
    assert.equal(agentA.agents.find((a) => a.id === agentA.id).reasoningEffort, 'high');

    const agentB = await fetch(`${base}/api/settings/agents`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: '助手B',
        prompt: 'Siri助手',
        providerId,
        modelId: 'gpt-demo',
        reasoningEffort: 'low',
        webPolicy: 'manual',
        siriPolicy: 'manual',
        allowedToolIds: [toolId],
      }),
    }).then((r) => r.json());

    // 先只绑定网页默认助手 A，不绑定 Siri 助手 → Siri 必须返回 503，绝不回退到 A
    await fetch(`${base}/api/settings/bindings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        webDefaultAgentId: agentA.id,
        auxProviderId: providerId,
        auxModelId: 'aux-judge',
      }),
    });

    const siriUnset = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: {
        ...proxyHeaders,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${activeScriptToken}`,
      },
      body: JSON.stringify({ session_id: 'siri-unset', request_id: 'r1', text: '你好' }),
    });
    assert.equal(siriUnset.status, 503);
    assert.ok(siriUnset.headers.get('content-type').includes('text/plain'));

    // 绑定 Siri 助手 B
    await fetch(`${base}/api/settings/bindings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ siriAgentId: agentB.id }),
    });

    // 3. Siri 手动确认流程：创建提醒 → unclear 追问不执行 → approve 执行并去重
    const siriTurn1 = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-1', request_id: 'turn-1', text: '帮我创建提醒' }),
    });
    assert.equal(siriTurn1.status, 200);
    const turn1Text = await siriTurn1.text();
    assert.ok(turn1Text.includes('是否继续'));
    assert.equal(mock.getToolExecCount(), 0);
    // 验证 Siri 助手 B 的思考深度 low 已随 Responses API 透传
    assert.deepEqual(mock.getLastRequest().reasoning, { effort: 'low' });

    // 相同 request_id + 相同内容：返回原询问，不重复调用模型
    const hitCountBeforeDup = mock.getHitPaths().length;
    const siriDup = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-1', request_id: 'turn-1', text: '帮我创建提醒' }),
    });
    assert.equal(siriDup.status, 200);
    assert.equal(await siriDup.text(), turn1Text);
    assert.equal(mock.getHitPaths().length, hitCountBeforeDup);

    // 相同 request_id + 不同内容：冲突 409
    const siriConflict = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-1', request_id: 'turn-1', text: '改了内容' }),
    });
    assert.equal(siriConflict.status, 409);

    // 模糊回答 → unclear，不执行
    mock.setAuxDecision('unclear');
    const siriUnclear = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-1', request_id: 'turn-2', text: '再晚一点吧' }),
    });
    assert.equal(siriUnclear.status, 200);
    assert.equal(mock.getToolExecCount(), 0);

    // 明确同意 → approve，原样执行一次工具
    mock.setAuxDecision('approve');
    const siriApprove = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-1', request_id: 'turn-3', text: '好的，执行吧' }),
    });
    assert.equal(siriApprove.status, 200);
    assert.ok((await siriApprove.text()).includes('完成'));
    assert.equal(mock.getToolExecCount(), 1);
    assert.equal(mock.getAuxCallCount(), 2);

    // 验证历史消息已持久化 AI 处理耗时 durationMs
    const chatsAfter = await fetch(`${base}/api/chats?source=siri`, {
      headers: { ...proxyHeaders, Cookie: cookieHeader },
    }).then((r) => r.json());
    const siriDetail = await fetch(`${base}/api/chats/${chatsAfter.chats[0].id}`, {
      headers: { ...proxyHeaders, Cookie: cookieHeader },
    }).then((r) => r.json());
    const assistantWithDur = siriDetail.messages.find((m) => m.role === 'assistant');
    assert.equal(typeof assistantWithDur.durationMs, 'number');
    assert.ok(assistantWithDur.durationMs >= 0);
    assert.equal(assistantWithDur.toolCalls[0].textOffset, assistantWithDur.text.length);

    // 省略 request_id 也应正常对话并返回 200 纯文本
    const siriNoReqId = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-no-req-id', text: '你好' }),
    });
    assert.equal(siriNoReqId.status, 200);
    assert.ok((await siriNoReqId.text()).length > 0);

    // 校验 /v1/responses 路径绝未重复 /v1
    assert.ok(mock.getHitPaths().every((p) => !p.includes('/v1/v1')));

    // 3.5 网页端自动授权工具调用：WebSocket 必须实时推送 executing 和 completed 两个 tool.result 事件
    const agentAuto = await fetch(`${base}/api/settings/agents`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: '自动助手',
        prompt: '网页自动执行工具助手',
        providerId,
        modelId: 'gpt-demo',
        webPolicy: 'auto',
        siriPolicy: 'manual',
        allowedToolIds: [toolId],
      }),
    }).then((r) => r.json());

    const autoEvents = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { ...proxyHeaders, Cookie: cookieHeader },
      });
      const received = [];
      const timeout = setTimeout(() => {
        ws.close();
        reject(new Error('等待 WebSocket 自动授权工具事件超时'));
      }, 8000);

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        received.push(msg);
        if (msg.event === 'ws.ready') {
          ws.send(
            JSON.stringify({
              event: 'chat.send',
              data: {
                agentId: agentAuto.id,
                providerId,
                modelId: 'gpt-demo',
                text: '帮我创建提醒',
              },
            }),
          );
        }
        if (msg.event === 'chat.completed' || msg.event === 'chat.error') {
          clearTimeout(timeout);
          ws.close();
          resolve(received);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    const autoToolEvents = autoEvents.filter((e) => e.event === 'tool.result');
    assert.ok(autoToolEvents.length >= 2, '自动授权应推送执行中与终态 tool.result');
    assert.equal(autoToolEvents[0].data.toolCall.state, 'executing');
    assert.equal(autoToolEvents[0].data.toolCall.policy, 'auto');
    assert.equal(autoToolEvents[0].data.toolCall.decision, '自动执行');
    assert.equal(autoToolEvents[1].data.toolCall.state, 'completed');
    assert.ok(autoToolEvents[1].data.toolCall.resultText.includes('周会'));
    assert.ok(autoToolEvents[0].data.messageId, 'tool.result 必须携带 messageId');
    const { conversationId, messageId, toolCall } = autoToolEvents[1].data;
    assert.equal(autoToolEvents[0].data.toolCall.textOffset, '我来安排📅。'.length);
    const streamed = autoEvents.filter((e) => e.event === 'chat.delta').map((e) => e.data.delta).join('');
    assert.equal(streamed, '我来安排📅。正在核对。已按你的要求完成提醒处理。');
    assert.equal(autoEvents.at(-1).data.text, streamed);
    const visibleParts = (msg) => splitAssistantReply(msg).map((part) => part.call?.id || part.text);
    const expected = ['我来安排📅。', toolCall.id, '正在核对。已按你的要求完成提醒处理。'];
    assert.deepEqual(visibleParts({ text: streamed, toolCalls: [toolCall] }), expected);
    const loadReply = async () => {
      const detail = await fetch(`${base}/api/chats/${conversationId}`, { headers: authHeaders }).then((r) => r.json());
      return detail.messages.find((m) => m.id === messageId);
    };
    assert.deepEqual(visibleParts(await loadReply()), expected);
    // 模拟升级前未记录工具位置的历史消息。
    getDb().prepare('UPDATE tool_calls SET text_offset = NULL WHERE id = ?').run(toolCall.id);
    assert.deepEqual(visibleParts(await loadReply()), expected);

    // 4. 删除助手 B：解除 Siri 绑定，保留网页默认助手 A；旧 Siri 会话返回 409，新 Siri 会话返回 503
    const delB = await fetch(`${base}/api/settings/agents/${agentB.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(delB.bindings.webDefaultAgentId, agentA.id);
    assert.equal(delB.bindings.siriAgentId, '');

    const oldSiriAfterDel = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-1', request_id: 'turn-4', text: '继续' }),
    });
    assert.equal(oldSiriAfterDel.status, 409);

    const newSiriAfterDel = await fetch(`${base}/api/shortcut/chat`, {
      method: 'POST',
      headers: { ...proxyHeaders, 'Content-Type': 'application/json', Authorization: `Bearer ${activeScriptToken}` },
      body: JSON.stringify({ session_id: 'siri-run-2', request_id: 'turn-1', text: '新对话' }),
    });
    assert.equal(newSiriAfterDel.status, 503);
  } finally {
    await serverObj.shutdown();
    await mock.close();
    config.workspacesDir = origWorkspaces;
    config.draftsDir = origDrafts;
    config.masterKeyPath = origMasterPath;
    resetMasterKeyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

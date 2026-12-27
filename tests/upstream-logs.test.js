import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createLiteChatServer } from '../server/index.js';
import { callResponsesApi, fetchUpstreamModels } from '../server/services/upstream.js';
import { encryptSecret } from '../server/security/auth.js';
import {
  clearUpstreamLogs,
  createPendingUpstreamLog,
  getUpstreamLogById,
  listUpstreamLogs,
  recordUpstreamLog,
  setUpstreamLogMaxCount,
  updateUpstreamLog,
} from '../server/services/upstreamLogs.js';

test('上游访问明细：独立库原始记录（含 Authorization、base64 图片、原始 SSE、GET /models）与保留条数裁剪', async (context) => {
  const server = createLiteChatServer({ dbPath: ':memory:', upstreamLogsDbPath: ':memory:' });
  const upstream = http.createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-test' }] }));
      return;
    }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_sse_1"}}\n\n');
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好"}\n\n');
      res.write(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_sse_1","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"你好"}]}],"usage":{"input_tokens":10,"output_tokens":2}}}\n\n',
      );
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'resp_json_1',
        status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 5, output_tokens: 1 },
      }),
    );
  });

  await Promise.all([
    new Promise((resolve) => server.httpServer.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve)),
  ]);

  context.after(async () => {
    await server.shutdown();
    upstream.closeAllConnections();
    upstream.close();
  });

  const apiBase = `http://127.0.0.1:${server.httpServer.address().port}`;
  const upBase = `http://127.0.0.1:${upstream.address().port}/v1`;
  const testKey = 'sk-raw-secret-12345';
  const imgDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

  // 1. 记录 GET /models
  const modelsRes = await fetchUpstreamModels(upBase, testKey, { providerName: '本地上游' });
  assert.deepEqual(modelsRes.models, ['gpt-test']);

  // 2. 记录流式 SSE POST /responses（含原始图片 base64 与原始 Authorization）
  const sseRes = await callResponsesApi({
    provider: { id: 'p1', name: '本地上游', base_url: upBase, api_key_enc: encryptSecret(testKey) },
    modelId: 'gpt-test',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: imgDataUrl }] }],
    stream: true,
    logMeta: { purpose: 'chat', entry: 'web', providerName: '本地上游' },
  });
  assert.equal(sseRes.text, '你好');

  // 3. 记录非流式 JSON POST /responses
  const jsonRes = await callResponsesApi({
    provider: { id: 'p1', name: '本地上游', base_url: upBase, api_key_enc: encryptSecret(testKey) },
    modelId: 'gpt-test',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    stream: false,
    logMeta: { purpose: 'aux', entry: 'siri', providerName: '本地上游' },
  });
  assert.equal(jsonRes.text, 'ok');

  const listed = listUpstreamLogs({ limit: 10 });
  assert.equal(listed.total, 3);
  assert.equal(listed.logs[0].purpose, 'aux');
  assert.equal(listed.logs[1].purpose, 'chat');
  assert.equal(listed.logs[2].purpose, 'models');

  // 验证原始记录均完整保留（不脱敏 Authorization、不替换图片 base64、保留原始 SSE）
  const sseDetail = getUpstreamLogById(listed.logs[1].id);
  assert.equal(sseDetail.reqHeaders.Authorization, `Bearer ${testKey}`);
  assert.equal(sseDetail.reqBodyText.includes(imgDataUrl), true);
  assert.equal(sseDetail.resBodyText.includes('event: response.output_text.delta'), true);
  assert.equal(sseDetail.resSummary?.text, '你好');

  // 验证 HTTP API（默认本机直连鉴权 + 禁缓存 + 筛选）
  const httpListRes = await fetch(`${apiBase}/api/settings/upstream-logs?purpose=chat`, {
    headers: { 'X-LiteChat-Request': '1', Origin: apiBase },
  });
  assert.equal(httpListRes.status, 200);
  assert.equal(httpListRes.headers.get('cache-control'), 'no-store, private');
  const httpList = await httpListRes.json();
  assert.equal(httpList.logs.length, 1);

  // 验证保留条数裁剪
  const cfgRes = await fetch(`${apiBase}/api/settings/upstream-logs/config`, {
    method: 'PUT',
    headers: { 'X-LiteChat-Request': '1', 'Content-Type': 'application/json', Origin: apiBase },
    body: JSON.stringify({ maxCount: 2 }),
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(listUpstreamLogs().total, 2);

  // 设为 0 时关闭记录并清空
  const zeroRes = setUpstreamLogMaxCount(0);
  assert.equal(zeroRes.maxCount, 0);
  assert.equal(listUpstreamLogs().total, 0);

  await fetchUpstreamModels(upBase, testKey);
  assert.equal(listUpstreamLogs().total, 0);

  // 验证并发场景下仍严格按 created_at DESC, id DESC 排序（最新发起在最前）
  setUpstreamLogMaxCount(10);
  recordUpstreamLog({ createdAt: 1000, purpose: 'chat', modelId: 'older', url: 'http://x' });
  recordUpstreamLog({ createdAt: 2000, purpose: 'chat', modelId: 'newer', url: 'http://x' });
  recordUpstreamLog({ createdAt: 1500, purpose: 'chat', modelId: 'middle', url: 'http://x' });
  const sortedCheck = listUpstreamLogs({ purpose: 'chat', limit: 3 });
  assert.deepEqual(
    sortedCheck.logs.map((r) => r.modelId),
    ['newer', 'middle', 'older'],
  );

  // 验证尚未返回的请求（pending）立即可查且支持状态筛选与后续更新
  const pendingId = createPendingUpstreamLog({
    createdAt: 3000,
    purpose: 'chat',
    modelId: 'inflight-model',
    url: 'http://x/responses',
    reqHeaders: { Authorization: 'Bearer sk-inflight' },
    reqBodyText: '{"test":1}',
  });
  const pendingList = listUpstreamLogs({ status: 'pending', limit: 10 });
  assert.equal(pendingList.logs.length, 1);
  assert.equal(pendingList.logs[0].id, pendingId);
  assert.equal(pendingList.logs[0].status, 'pending');
  assert.equal(pendingList.logs[0].durationMs, null);
  updateUpstreamLog(pendingId, { httpStatus: 200, status: 'completed', durationMs: 420, resBodyText: '{}' });
  assert.equal(listUpstreamLogs({ status: 'pending', limit: 10 }).logs.length, 0);
  assert.equal(getUpstreamLogById(pendingId).status, 'completed');
  assert.equal(getUpstreamLogById(pendingId).durationMs, 420);
  setUpstreamLogMaxCount(0);

  // 非法配置拒绝
  assert.throws(() => setUpstreamLogMaxCount(-1));
  assert.throws(() => setUpstreamLogMaxCount(5001));

  assert.equal(clearUpstreamLogs(), 0);
});

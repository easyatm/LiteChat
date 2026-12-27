import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { config } from '../server/config.js';
import { createLiteChatServer } from '../server/index.js';
import { resetMasterKeyCache } from '../server/security/auth.js';
import { projectMcpEvents } from '../server/services/projectMcp.js';

async function rpc(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: res.status, json, text };
}

test('项目独立 MCP Server：使用项目 UUID、免网页认证、可选密钥、工具权限与调用记录', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-pmcp-'));
  const oldWorkspaces = config.workspacesDir;
  const oldMasterKey = config.masterKeyPath;
  config.workspacesDir = path.join(tmpDir, 'workspaces');
  config.masterKeyPath = path.join(tmpDir, 'master.key');
  resetMasterKeyCache();

  const { httpServer, shutdown } = createLiteChatServer({
    dbPath: path.join(tmpDir, 'test.sqlite'),
    upstreamLogsDbPath: path.join(tmpDir, 'logs.sqlite'),
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-LiteChat-Request': '1' };

  const liveEvents = [];
  const onLog = (evt) => liveEvents.push(evt);
  projectMcpEvents.on('log', onLog);

  try {
    // 创建项目
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'MCP演示项目', permission: 'write', description: '用于测试项目介绍与 MCP 调用' }),
    });
    assert.equal(projRes.status, 200);
    const project = await projRes.json();
    assert.equal(project.description, '用于测试项目介绍与 MCP 调用');

    // 默认未启用
    const cfgRes0 = await fetch(`${baseUrl}/api/projects/${project.id}/mcp`, { headers: adminHeaders });
    assert.equal(cfgRes0.status, 200);
    const cfg0 = await cfgRes0.json();
    assert.equal(cfg0.enabled, false);
    assert.equal(cfg0.token, project.id);
    assert.equal(cfg0.url, `http://127.0.0.1:${addr.port}/mcp/${project.id}`);
    assert.equal(cfg0.tools.length, 9);

    // 未启用时返回 404
    const disabledCall = await rpc(cfg0.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(disabledCall.status, 404);

    // 启用且不设密钥
    const enableRes = await fetch(`${baseUrl}/api/projects/${project.id}/mcp`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ enabled: true, accessKey: '' }),
    });
    assert.equal(enableRes.status, 200);
    const cfg1 = await enableRes.json();
    assert.equal(cfg1.enabled, true);
    assert.equal(cfg1.hasKey, false);

    // 模拟公网远程 AI 访问（无 Cookie、无 CSRF、带 X-Forwarded-For）
    const remoteHeaders = { 'X-Forwarded-For': '203.0.113.88', 'User-Agent': 'RemoteMCPClient/1.0' };
    const initRes = await rpc(cfg1.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    }, remoteHeaders);
    assert.equal(initRes.status, 200);
    assert.equal(initRes.json.result.capabilities.tools.listChanged, false);

    const notifRes = await rpc(cfg1.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, remoteHeaders);
    assert.equal(notifRes.status, 202);

    const listToolsRes = await rpc(cfg1.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, remoteHeaders);
    assert.equal(listToolsRes.status, 200);
    assert.equal(listToolsRes.json.result.tools.length, 9);

    // 调用 workspace_info 获取项目介绍
    const infoRes = await rpc(cfg1.url, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'workspace_info', arguments: {} },
    }, remoteHeaders);
    assert.equal(infoRes.status, 200);
    assert.equal(infoRes.json.result.isError, false);
    const infoJson = JSON.parse(infoRes.json.result.content[0].text);
    assert.equal(infoJson.name, 'MCP演示项目');
    assert.equal(infoJson.description, '用于测试项目介绍与 MCP 调用');

    // 写入文件 -> 读取文件 -> 列表验证
    const writeRes = await rpc(cfg1.url, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workspace_write', arguments: { path: 'hello.txt', content: 'hi from mcp' } },
    }, remoteHeaders);
    assert.equal(writeRes.status, 200);
    assert.equal(writeRes.json.result.isError, false);

    const readRes = await rpc(cfg1.url, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'workspace_read', arguments: { path: 'hello.txt' } },
    }, remoteHeaders);
    assert.equal(readRes.status, 200);
    assert.match(readRes.json.result.content[0].text, /hi from mcp/);

    // 实时事件与日志列表均已记录
    assert.equal(liveEvents.length, 3);
    assert.equal(liveEvents[0].projectId, project.id);
    assert.equal(liveEvents[0].log.toolName, 'workspace_info');
    assert.equal(liveEvents[0].log.clientIp, '203.0.113.88');

    // 设置可选访问密钥
    const keyRes = await fetch(`${baseUrl}/api/projects/${project.id}/mcp`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ accessKey: 'secret-demo-key' }),
    });
    const cfg2 = await keyRes.json();
    assert.equal(cfg2.hasKey, true);
    assert.equal(cfg2.key, 'secret-demo-key');

    // 无密钥被拒绝并记为 denied
    const deniedRes = await rpc(cfg2.url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'workspace_list', arguments: { path: '' } },
    }, remoteHeaders);
    assert.equal(deniedRes.status, 401);

    // 正确 Bearer 密钥放行
    const okWithKey = await rpc(cfg2.url, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'workspace_list', arguments: { path: '' } },
    }, { ...remoteHeaders, Authorization: 'Bearer secret-demo-key' });
    assert.equal(okWithKey.status, 200);
    assert.equal(okWithKey.json.result.isError, false);

    // 切换项目为只读权限 -> 禁止写入工具
    await fetch(`${baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ permission: 'read' }),
    });
    const roList = await rpc(cfg2.url, { jsonrpc: '2.0', id: 7, method: 'tools/list' }, { Authorization: 'Bearer secret-demo-key' });
    assert.equal(roList.json.result.tools.length, 4);
    const roWrite = await rpc(cfg2.url, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'workspace_write', arguments: { path: 'blocked.txt', content: 'nope' } },
    }, { Authorization: 'Bearer secret-demo-key' });
    assert.equal(roWrite.json.result.isError, true);

    // 固定使用项目 UUID（ping 正常响应）
    const pingRes = await rpc(cfg2.url, { jsonrpc: '2.0', id: 9, method: 'ping' }, { Authorization: 'Bearer secret-demo-key' });
    assert.equal(pingRes.status, 200);

    // 日志列表、详情与清空
    const logsRes = await fetch(`${baseUrl}/api/projects/${project.id}/mcp/logs`, { headers: adminHeaders });
    const logsData = await logsRes.json();
    assert.equal(logsData.logs.length, 6);
    assert.equal(logsData.logs.some((item) => item.status === 'denied'), true);

    const detailRes = await fetch(`${baseUrl}/api/projects/${project.id}/mcp/logs/${logsData.logs[0].id}`, { headers: adminHeaders });
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.id, logsData.logs[0].id);

    const clearRes = await fetch(`${baseUrl}/api/projects/${project.id}/mcp/logs`, { method: 'DELETE', headers: adminHeaders });
    assert.equal(clearRes.status, 200);
    const logsAfter = await (await fetch(`${baseUrl}/api/projects/${project.id}/mcp/logs`, { headers: adminHeaders })).json();
    assert.equal(logsAfter.logs.length, 0);

    // GET 非 POST 返回 405
    const getRes = await fetch(cfg2.url, { headers: { Authorization: 'Bearer secret-demo-key' } });
    assert.equal(getRes.status, 405);
  } finally {
    projectMcpEvents.off('log', onLog);
    await shutdown();
    config.workspacesDir = oldWorkspaces;
    config.masterKeyPath = oldMasterKey;
    resetMasterKeyCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

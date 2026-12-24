import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { config } from '../server/config.js';
import { closeDb, initDb } from '../server/db.js';
import {
  archiveDraftsToConversation,
  deleteDraftFile,
  getWorkspaceFileById,
  queryWorkspaceFiles,
  removeConversationWorkspaceDir,
  saveDraftUpload,
} from '../server/services/files.js';
import { inspectImageBuffer, inspectTextBuffer } from '../server/services/imageHelper.js';
import { aggregateUsageRecords } from '../server/services/usage.js';
import { buildUpstreamUrls, normalizeMcpEndpoint } from '../server/services/urlHelper.js';

test('上游 URL 规则：绝不自动追加 /v1，保留自定义前缀，拒绝非法形式', () => {
  assert.deepEqual(buildUpstreamUrls('192.168.1.20:8000'), {
    baseUrl: 'http://192.168.1.20:8000',
    responsesUrl: 'http://192.168.1.20:8000/responses',
    modelsUrl: 'http://192.168.1.20:8000/models',
    isPlainHttp: true,
  });
  assert.deepEqual(buildUpstreamUrls('192.168.1.20:8000/v1/'), {
    baseUrl: 'http://192.168.1.20:8000/v1',
    responsesUrl: 'http://192.168.1.20:8000/v1/responses',
    modelsUrl: 'http://192.168.1.20:8000/v1/models',
    isPlainHttp: true,
  });
  assert.deepEqual(buildUpstreamUrls('https://ai.example.com/custom/v1/'), {
    baseUrl: 'https://ai.example.com/custom/v1',
    responsesUrl: 'https://ai.example.com/custom/v1/responses',
    modelsUrl: 'https://ai.example.com/custom/v1/models',
    isPlainHttp: false,
  });
  assert.equal(buildUpstreamUrls('ftp://example.com'), null);
  assert.equal(buildUpstreamUrls('https://user:pass@example.com/v1'), null);
  assert.equal(buildUpstreamUrls('https://example.com/v1?foo=1'), null);
  assert.equal(buildUpstreamUrls('https://example.com/v1#bar'), null);

  assert.equal(normalizeMcpEndpoint('https://mcp.example.com/sse?key=1'), 'https://mcp.example.com/sse?key=1');
  assert.equal(normalizeMcpEndpoint('mcp.example.com/mcp'), '');
});

test('Token 用量计算口径：净输入/净输出/缓存/思考去重汇总及缺失处理', () => {
  // 规划验收样例：输入 1200（缓存 800）、输出 300（思考 90）→ 400 / 210 / 800 / 90
  const single = aggregateUsageRecords([
    {
      requestKey: 'p1:resp_1',
      rawUsage: {
        input_tokens: 1200,
        input_tokens_details: { cached_tokens: 800 },
        output_tokens: 300,
        output_tokens_details: { reasoning_tokens: 90 },
      },
    },
    // 同一 requestKey 重放不得重复累加
    {
      requestKey: 'p1:resp_1',
      rawUsage: {
        input_tokens: 1200,
        input_tokens_details: { cached_tokens: 800 },
        output_tokens: 300,
        output_tokens_details: { reasoning_tokens: 90 },
      },
    },
  ]);
  assert.deepEqual(single, {
    inputTokens: 400,
    outputTokens: 210,
    cachedTokens: 800,
    reasoningTokens: 90,
    complete: true,
    requestCount: 1,
  });

  // 零值保留
  const zeros = aggregateUsageRecords([
    {
      requestKey: 'p1:resp_z',
      rawUsage: {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 50,
        output_tokens_details: { reasoning_tokens: 0 },
      },
    },
  ]);
  assert.equal(zeros.cachedTokens, 0);
  assert.equal(zeros.reasoningTokens, 0);
  assert.equal(zeros.inputTokens, 100);
  assert.equal(zeros.outputTokens, 50);

  // 缺失明细时，依赖项为 null
  const missing = aggregateUsageRecords([
    {
      requestKey: 'p1:resp_m',
      rawUsage: {
        input_tokens: 100,
        output_tokens: 50,
      },
    },
  ]);
  assert.equal(missing.inputTokens, null);
  assert.equal(missing.outputTokens, null);
  assert.equal(missing.cachedTokens, null);
  assert.equal(missing.reasoningTokens, null);
  assert.equal(missing.complete, false);
});

test('附件校验：魔数检查、伪造格式拦截与 UTF-8 校验', () => {
  // 最小合法 1x1 PNG
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const okPng = inspectImageBuffer(png);
  assert.equal(okPng.ok, true);
  assert.equal(okPng.mime, 'image/png');
  assert.equal(okPng.width, 1);

  // 伪造 PNG（文本内容）必须拒绝
  assert.equal(inspectImageBuffer(Buffer.from('not a real png')).ok, false);

  // 合法 UTF-8 文本与包含 NUL 字节的伪文本
  assert.equal(inspectTextBuffer(Buffer.from('你好，LiteChat'), '.txt').ok, true);
  assert.equal(inspectTextBuffer(Buffer.from([0x41, 0x00, 0x42]), '.txt').ok, false);
});

test('文件工作目录隔离、草稿移除与同名附件不覆盖', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-files-'));
  const origWorkspaces = config.workspacesDir;
  const origDrafts = config.draftsDir;
  config.workspacesDir = path.join(tmpDir, 'workspaces');
  config.draftsDir = path.join(tmpDir, 'drafts');
  const db = initDb(path.join(tmpDir, 'test.sqlite'));

  try {
    const now = Date.now();
    db.prepare(
      `INSERT INTO conversations(id, source, title, agent_name_snapshot, provider_id, model_id, created_at, updated_at)
       VALUES ('cv_alpha', 'web', '会话A', '助手', 'p1', 'm1', ?, ?),
              ('cv_beta', 'web', '会话B', '助手', 'p1', 'm1', ?, ?)`,
    ).run(now, now, now, now);

    // 草稿移除不进入资料空间
    const d0 = saveDraftUpload(Buffer.from('temp'), 'draft.txt');
    assert.equal(d0.ok, true);
    deleteDraftFile(d0.draft.id);
    assert.equal(queryWorkspaceFiles().files.length, 0);

    // 同名文件先后归档到同一会话，互不覆盖
    const d1 = saveDraftUpload(Buffer.from('first'), 'notes.txt');
    const d2 = saveDraftUpload(Buffer.from('second'), 'notes.txt');
    const [f1] = archiveDraftsToConversation({
      conversationId: 'cv_alpha',
      messageId: 'msg_1',
      draftIds: [d1.draft.id],
    });
    const [f2] = archiveDraftsToConversation({
      conversationId: 'cv_alpha',
      messageId: 'msg_2',
      draftIds: [d2.draft.id],
    });
    assert.notEqual(f1.id, f2.id);
    assert.equal(fs.readFileSync(getWorkspaceFileById(f1.id).filePath, 'utf8'), 'first');
    assert.equal(fs.readFileSync(getWorkspaceFileById(f2.id).filePath, 'utf8'), 'second');

    // 会话 B 不可见会话 A 的文件
    assert.equal(queryWorkspaceFiles({ conversationId: 'cv_beta' }).files.length, 0);
    assert.equal(queryWorkspaceFiles({ conversationId: 'cv_alpha' }).files.length, 2);

    // 删除会话 A 目录不影响会话 B
    removeConversationWorkspaceDir('cv_alpha');
    assert.equal(fs.existsSync(path.join(config.workspacesDir, 'cv_alpha')), false);
  } finally {
    closeDb();
    config.workspacesDir = origWorkspaces;
    config.draftsDir = origDrafts;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

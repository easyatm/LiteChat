import { config } from '../config.js';
import { logger } from '../logger.js';
import { decryptSecret } from '../security/auth.js';
import { buildUpstreamUrls } from './urlHelper.js';
import { createPendingUpstreamLog, headersToObject, updateUpstreamLog } from './upstreamLogs.js';

// OpenAI Responses API 适配器（严格保留路径前缀，绝不自动补 /v1，绝不回退 Chat Completions）

/**
 * 脱敏远程上游错误信息，避免泄漏内部地址、密钥或超长 HTML
 */
export function sanitizeUpstreamError(status, rawText) {
  if (status === 401 || status === 403) {
    return '上游认证失败，请检查 API 密钥配置';
  }
  if (status === 404) {
    return '上游接口地址不存在，请检查基础地址与路径前缀（LiteChat 不会自动追加 /v1）';
  }
  if (status === 429) {
    return '上游请求频率或配额超限，请稍后重试';
  }
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      const msg = parsed?.error?.message || parsed?.message || '';
      if (typeof msg === 'string' && msg.trim()) {
        if (/context.?length|maximum.?context|token.?limit|too many tokens/i.test(msg)) {
          return `上下文长度超出模型限制：${msg.slice(0, 180)}`;
        }
        return msg.replace(/sk-[a-zA-Z0-9_-]+/g, '[已脱敏]').slice(0, 220);
      }
    } catch {
      // 非 JSON 响应忽略原始内容（防止回显 HTML 页面）
    }
  }
  if (status >= 500) {
    return `上游服务异常（HTTP ${status}）`;
  }
  return status ? `上游请求失败（HTTP ${status}）` : '上游连接失败';
}

function buildHeaders(provider) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  const apiKey = provider?.api_key_enc ? decryptSecret(provider.api_key_enc) : '';
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

/**
 * 向指定上游请求 GET /models 发现模型列表
 */
export async function fetchUpstreamModels(baseUrl, apiKeyPlain = '', logMeta = {}) {
  const urls = buildUpstreamUrls(baseUrl);
  if (!urls) {
    throw new Error('上游基础地址格式不正确');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.modelsFetchTimeoutMs);
  const startAt = Date.now();
  const headers = { Accept: 'application/json' };
  if (apiKeyPlain) {
    headers.Authorization = `Bearer ${apiKeyPlain}`;
  }
  let httpStatus = null;
  let resHeaders = {};
  let resBodyText = '';
  let status = 'completed';
  let errorText = '';
  const logId = createPendingUpstreamLog({
    createdAt: startAt,
    purpose: 'models',
    entry: logMeta.entry || 'settings',
    providerId: logMeta.providerId || '',
    providerName: logMeta.providerName || '',
    modelId: '',
    stream: false,
    method: 'GET',
    url: urls.modelsUrl,
    reqHeaders: headers,
    reqBodyText: '',
  });
  try {
    const res = await fetch(urls.modelsUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    httpStatus = res.status;
    resHeaders = headersToObject(res.headers);
    const text = await res.text();
    resBodyText = text;
    if (!res.ok) {
      status = 'failed';
      errorText = sanitizeUpstreamError(res.status, text);
      throw new Error(errorText);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      status = 'error';
      errorText = '上游 /models 返回的内容不是有效的 JSON';
      throw new Error(errorText);
    }
    const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = [];
    const seen = new Set();
    for (const item of rawList) {
      const id = typeof item === 'string' ? item.trim() : String(item?.id || item?.name || '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return { modelsUrl: urls.modelsUrl, models: ids };
  } catch (err) {
    if (err?.name === 'AbortError') {
      status = 'timeout';
      errorText = '拉取模型列表超时';
      throw new Error(errorText);
    }
    if (!errorText) {
      status = 'error';
      errorText = err?.message || '拉取模型列表失败';
    }
    throw err;
  } finally {
    clearTimeout(timer);
    updateUpstreamLog(logId, {
      durationMs: Date.now() - startAt,
      httpStatus,
      status,
      errorText,
      resHeaders,
      resBodyText,
    });
  }
}

/**
 * 将 Response body 按 SSE（data: ...）逐事件解析，同时保留原始文本片段
 */
async function consumeSseStream(bodyStream, onEvent, onRawChunk = null) {
  const reader = bodyStream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = '';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = '';
      return;
    }
    const raw = dataLines.join('\n').trim();
    const evtName = currentEvent;
    currentEvent = '';
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    try {
      const payload = JSON.parse(raw);
      onEvent(evtName || payload?.type || '', payload);
    } catch {
      // 跳过无法解析的碎片行，不破坏流
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    if (onRawChunk && chunk) onRawChunk(chunk);
    buffer += chunk;
    let lineBreak;
    while ((lineBreak = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, lineBreak);
      buffer = buffer.slice(lineBreak + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (line === '') {
        flushEvent();
      } else if (line.startsWith(':')) {
        // SSE 注释/心跳
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }
  if (buffer.trim()) {
    const trimmed = buffer.trim();
    if (trimmed.startsWith('data:')) {
      dataLines.push(trimmed.slice(5).trimStart());
    }
  }
  flushEvent();
}

/**
 * 发起单次 OpenAI Responses API 请求（支持 SSE 流式与普通 JSON 回退）
 * 返回：
 * {
 *   responseId: string,
 *   outputItems: Array<object>,
 *   text: string,
 *   functionCalls: Array<{ call_id, name, arguments, textOffset }>,
 *   usage: object | null,
 *   status: 'completed' | 'incomplete' | 'failed',
 *   incompleteReason: string
 * }
 */
const validReasoningEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

export function normalizeReasoningEffort(value) {
  const s = String(value || '').trim().toLowerCase();
  return validReasoningEfforts.has(s) ? s : '';
}

export async function callResponsesApi({
  provider,
  modelId,
  instructions,
  input,
  tools = [],
  reasoningEffort = '',
  stream = true,
  signal,
  onDelta,
  timeoutMs = config.upstreamTimeoutMs,
  logMeta = {},
}) {
  const urls = buildUpstreamUrls(provider?.base_url);
  if (!urls) {
    throw new Error('上游地址无效');
  }

  const body = {
    model: modelId,
    input,
    stream,
  };
  if (instructions) body.instructions = instructions;
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    if (tools.some(tool => tool.name?.startsWith('workspace_'))) body.parallel_tool_calls = false;
  }
  const cleanEffort = normalizeReasoningEffort(reasoningEffort);
  if (cleanEffort) {
    body.reasoning = { effort: cleanEffort };
  }

  const reqHeaders = buildHeaders(provider);
  const reqBodyText = JSON.stringify(body);
  let resHeaders = {};
  let resBodyText = '';
  let httpStatus = null;
  let logStatus = 'completed';
  let logErrorText = '';
  const rawSseChunks = [];

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      const e = new Error('已停止');
      e.code = 'ABORTED';
      throw e;
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let responseId = '';
  let text = '';
  let usage = null;
  let finalStatus = 'completed';
  let incompleteReason = '';
  const outputItems = [];
  const itemsByIndex = new Map();
  const fcArgsMap = new Map(); // call_id or item_id -> accumulated arguments
  const functionCalls = [];

  const startAt = Date.now();
  const logId = createPendingUpstreamLog({
    createdAt: startAt,
    purpose: logMeta.purpose || 'chat',
    entry: logMeta.entry || 'web',
    conversationId: logMeta.conversationId || '',
    messageId: logMeta.messageId || '',
    providerId: logMeta.providerId || provider?.id || '',
    providerName: logMeta.providerName || provider?.name || '',
    modelId,
    stream,
    method: 'POST',
    url: urls.responsesUrl,
    reqHeaders,
    reqBodyText,
  });
  logger.info('UPSTREAM', '发起 Responses 请求', {
    url: urls.responsesUrl,
    model: modelId,
    stream,
    tools: tools.length,
    reasoning: cleanEffort || 'default',
  });

  try {
    const res = await fetch(urls.responsesUrl, {
      method: 'POST',
      headers: reqHeaders,
      body: reqBodyText,
      signal: controller.signal,
    });

    httpStatus = res.status;
    resHeaders = headersToObject(res.headers);
    updateUpstreamLog(logId, { httpStatus, resHeaders });
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      resBodyText = errText;
      logStatus = 'failed';
      const e = new Error(sanitizeUpstreamError(res.status, errText));
      logErrorText = e.message;
      e.httpStatus = res.status;
      logger.warn('UPSTREAM', 'Responses 请求返回错误', {
        model: modelId,
        status: res.status,
        ms: Date.now() - startAt,
        err: e.message,
      });
      throw e;
    }

    if (stream && contentType.includes('text/event-stream') && res.body) {
      await consumeSseStream(
        res.body,
        (eventType, payload) => {
          const type = eventType || payload?.type;
          if (type === 'response.created' || type === 'response.in_progress') {
            if (payload?.response?.id) responseId = payload.response.id;
          } else if (type === 'response.output_text.delta') {
            const delta = typeof payload?.delta === 'string' ? payload.delta : '';
            if (delta) {
              text += delta;
              if (onDelta) onDelta(delta);
            }
          } else if (type === 'response.function_call_arguments.delta') {
            const key = payload?.item_id || payload?.call_id || `idx_${payload?.output_index ?? 0}`;
            const prev = fcArgsMap.get(key) || '';
            fcArgsMap.set(key, prev + String(payload?.delta || ''));
          } else if (type === 'response.function_call_arguments.done') {
            const key = payload?.item_id || payload?.call_id || `idx_${payload?.output_index ?? 0}`;
            if (typeof payload?.arguments === 'string') {
              fcArgsMap.set(key, payload.arguments);
            }
          } else if (type === 'response.output_item.done') {
            const item = payload?.item;
            if (item && typeof item === 'object') {
              const idx = payload?.output_index ?? outputItems.length;
              itemsByIndex.set(idx, item);
            }
          } else if (
            type === 'response.completed' ||
            type === 'response.incomplete' ||
            type === 'response.failed'
          ) {
            const resp = payload?.response;
            if (resp) {
              if (resp.id) responseId = resp.id;
              // 仅从终态读取 usage，流式增量不参与累加
              if (resp.usage && typeof resp.usage === 'object') {
                usage = resp.usage;
              }
              if (Array.isArray(resp.output)) {
                itemsByIndex.clear();
                resp.output.forEach((it, idx) => itemsByIndex.set(idx, it));
              }
              if (type === 'response.incomplete') {
                finalStatus = 'incomplete';
                incompleteReason = resp?.incomplete_details?.reason || '回复未完成';
              } else if (type === 'response.failed') {
                finalStatus = 'failed';
                incompleteReason = resp?.error?.message
                  ? sanitizeUpstreamError(502, JSON.stringify({ error: resp.error }))
                  : '上游生成失败';
              } else {
                finalStatus = 'completed';
              }
            }
          } else if (type === 'error') {
            finalStatus = 'failed';
            incompleteReason = sanitizeUpstreamError(502, JSON.stringify({ error: payload?.error || payload }));
          }
        },
        (chunk) => rawSseChunks.push(chunk),
      );
      resBodyText = rawSseChunks.join('');
    } else {
      // 非流式或上游返回完整 JSON 响应
      const jsonText = await res.text();
      resBodyText = jsonText;
      let data;
      try {
        data = JSON.parse(jsonText);
      } catch {
        throw new Error('上游返回的响应不是有效的 JSON');
      }
      responseId = data?.id || '';
      usage = data?.usage && typeof data.usage === 'object' ? data.usage : null;
      if (data?.status === 'incomplete') {
        finalStatus = 'incomplete';
        incompleteReason = data?.incomplete_details?.reason || '回复未完成';
      } else if (data?.status === 'failed') {
        finalStatus = 'failed';
        incompleteReason = data?.error?.message
          ? sanitizeUpstreamError(502, JSON.stringify({ error: data.error }))
          : '上游生成失败';
      }
      const list = Array.isArray(data?.output) ? data.output : [];
      list.forEach((it, idx) => itemsByIndex.set(idx, it));
    }

    // 按输出索引顺序整理结构化 outputItems、文本与函数调用
    const sortedIndexes = [...itemsByIndex.keys()].sort((a, b) => a - b);
    let textFromItems = '';
    for (const idx of sortedIndexes) {
      const item = itemsByIndex.get(idx);
      if (!item) continue;
      outputItems.push(item);
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string') {
            textFromItems += part.text;
          }
        }
      } else if (item.type === 'function_call') {
        const rawArgs =
          typeof item.arguments === 'string'
            ? item.arguments
            : fcArgsMap.get(item.id) || fcArgsMap.get(item.call_id) || '';
        functionCalls.push({
          id: item.id || '',
          call_id: item.call_id || item.id || '',
          name: String(item.name || ''),
          arguments: rawArgs,
          textOffset: textFromItems.length,
        });
      }
    }

    if (!text) {
      text = textFromItems;
    } else if (text !== textFromItems) {
      // 部分兼容端点只推送文本增量，终态缺少对应文本项，按实际收到的正文定位。
      for (const call of functionCalls) call.textOffset = text.length;
    }

    logger.info('UPSTREAM', 'Responses 请求完成', {
      model: modelId,
      status: finalStatus,
      ms: Date.now() - startAt,
      calls: functionCalls.length,
      textLen: text.length,
    });

    logStatus = finalStatus;
    logErrorText = incompleteReason || '';

    return {
      responseId,
      outputItems,
      text,
      functionCalls,
      usage,
      status: finalStatus,
      incompleteReason,
    };
  } catch (err) {
    if (rawSseChunks.length && !resBodyText) {
      resBodyText = rawSseChunks.join('');
    }
    if (err?.name === 'AbortError') {
      if (timedOut) {
        logStatus = 'timeout';
        logErrorText = '上游服务响应超时';
        logger.warn('UPSTREAM', 'Responses 请求超时', { model: modelId, ms: Date.now() - startAt });
        const e = new Error('上游服务响应超时');
        e.code = 'TIMEOUT';
        e.partialText = text;
        e.usage = usage;
        e.responseId = responseId;
        throw e;
      }
      logStatus = 'aborted';
      logErrorText = '已停止生成';
      logger.info('UPSTREAM', 'Responses 请求已停止', { model: modelId, ms: Date.now() - startAt });
      const e = new Error('已停止生成');
      e.code = 'ABORTED';
      e.partialText = text;
      e.usage = usage;
      e.responseId = responseId;
      throw e;
    }
    if (!logErrorText) {
      logStatus = err?.httpStatus ? 'failed' : 'error';
      logErrorText = err?.message || '上游请求异常';
    }
    if (!err?.httpStatus) {
      logger.error('UPSTREAM', 'Responses 请求异常', {
        model: modelId,
        ms: Date.now() - startAt,
        err: err?.message,
      });
    }
    err.partialText = text;
    err.usage = usage;
    err.responseId = responseId;
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    updateUpstreamLog(logId, {
      durationMs: Date.now() - startAt,
      httpStatus,
      status: logStatus,
      errorText: logErrorText,
      responseId,
      usage,
      resHeaders,
      resBodyText,
      resSummary: stream
        ? {
            id: responseId,
            status: finalStatus,
            incompleteReason,
            usage,
            output: outputItems,
            text,
            functionCalls,
          }
        : null,
    });
  }
}

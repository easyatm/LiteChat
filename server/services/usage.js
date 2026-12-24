// 回复 Token 用量解析与汇总（严格遵循规划第 4.4 节口径）

function isValidCount(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/**
 * 从单次上游响应的 usage 对象提取规范化字段
 */
export function parseRawUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      valid: false,
      totalInput: null,
      totalOutput: null,
      cachedTokens: null,
      reasoningTokens: null,
    };
  }
  const totalInput = isValidCount(raw.input_tokens) ? raw.input_tokens : null;
  const totalOutput = isValidCount(raw.output_tokens) ? raw.output_tokens : null;
  const cachedTokens =
    raw.input_tokens_details && isValidCount(raw.input_tokens_details.cached_tokens)
      ? raw.input_tokens_details.cached_tokens
      : null;
  const reasoningTokens =
    raw.output_tokens_details && isValidCount(raw.output_tokens_details.reasoning_tokens)
      ? raw.output_tokens_details.reasoning_tokens
      : null;

  const valid =
    totalInput !== null &&
    totalOutput !== null &&
    cachedTokens !== null &&
    reasoningTokens !== null &&
    totalInput >= cachedTokens &&
    totalOutput >= reasoningTokens;

  return {
    valid,
    totalInput,
    totalOutput,
    cachedTokens,
    reasoningTokens,
  };
}

/**
 * 按去重后的上游调用记录列表汇总单条可见助手回复的用量快照
 * records: Array<{ requestKey: string, rawUsage: object | null }>
 * 返回口径：
 * - inputTokens = totalInput - cachedTokens
 * - outputTokens = totalOutput - reasoningTokens
 * - cachedTokens = 缓存子集
 * - reasoningTokens = 思考子集
 * 任一记录缺失、异常或明细大于总量时，对应项及其依赖差值返回 null（前端展示 —）
 */
export function aggregateUsageRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return {
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      reasoningTokens: null,
      complete: false,
      requestCount: 0,
    };
  }

  // 按 requestKey 去重（保留最新有效记录）
  const dedup = new Map();
  for (const rec of records) {
    if (!rec || !rec.requestKey) continue;
    dedup.set(rec.requestKey, rec.rawUsage ?? null);
  }

  let totalInputSum = 0;
  let totalOutputSum = 0;
  let cachedSum = 0;
  let reasoningSum = 0;

  let totalInputOk = true;
  let totalOutputOk = true;
  let cachedOk = true;
  let reasoningOk = true;

  for (const raw of dedup.values()) {
    const parsed = parseRawUsage(raw);
    if (parsed.totalInput === null) {
      totalInputOk = false;
    } else {
      totalInputSum += parsed.totalInput;
    }
    if (parsed.totalOutput === null) {
      totalOutputOk = false;
    } else {
      totalOutputSum += parsed.totalOutput;
    }
    if (parsed.cachedTokens === null) {
      cachedOk = false;
    } else {
      cachedSum += parsed.cachedTokens;
    }
    if (parsed.reasoningTokens === null) {
      reasoningOk = false;
    } else {
      reasoningSum += parsed.reasoningTokens;
    }
  }

  const netInput =
    totalInputOk && cachedOk && totalInputSum >= cachedSum ? totalInputSum - cachedSum : null;
  const netOutput =
    totalOutputOk && reasoningOk && totalOutputSum >= reasoningSum
      ? totalOutputSum - reasoningSum
      : null;

  const finalCached = cachedOk ? cachedSum : null;
  const finalReasoning = reasoningOk ? reasoningSum : null;

  const complete =
    netInput !== null && netOutput !== null && finalCached !== null && finalReasoning !== null;

  return {
    inputTokens: netInput,
    outputTokens: netOutput,
    cachedTokens: finalCached,
    reasoningTokens: finalReasoning,
    complete,
    requestCount: dedup.size,
  };
}

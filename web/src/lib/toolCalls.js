// 偏移量按 JS 字符串下标计；同一位置的多次调用保持服务端顺序。
export function splitAssistantReply({ text = '', toolCalls = [] }) {
  const parts = [];
  let start = 0;
  for (const call of toolCalls) {
    const offset = Number.isInteger(call.textOffset) ? call.textOffset : text.length;
    const end = Math.max(start, Math.min(offset, text.length));
    if (end > start) parts.push({ key: `text-${start}`, text: text.slice(start, end) });
    parts.push({ key: call.id, call });
    start = end;
  }
  if (start < text.length) parts.push({ key: `text-${start}`, text: text.slice(start) });
  return parts;
}

export function previewToolArgs(args) {
  return Object.entries(args || {})
    .filter(([, value]) => value != null && value !== '')
    .slice(0, 3)
    .map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) }));
}

export function formatToolData(raw) {
  const first = raw.trimStart()[0];
  if (first !== '{' && first !== '[') return raw;
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    // 工具可能返回截断的 JSON 或混合文本，保留原文。
    return raw;
  }
}

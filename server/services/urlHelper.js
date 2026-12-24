// 上游与 MCP 地址校验与拼接规则（绝不自动补 /v1）

/**
 * 规范化 OpenAI Responses 兼容上游地址
 * 缺省协议补 http://，保留已有路径前缀，仅去掉末尾多余的 /
 */
export function normalizeUpstreamUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[?#\s]/.test(trimmed)) return '';
  if (/^[a-z][\w+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
    return '';
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname) return '';
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    if (parsed.search || parsed.hash) return '';
    // 保留原始路径前缀，仅去掉末尾斜杠
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${cleanPath}`;
  } catch {
    return '';
  }
}

/**
 * 由基础地址构造对话与模型发现地址
 */
export function buildUpstreamUrls(raw) {
  const baseUrl = normalizeUpstreamUrl(raw);
  if (!baseUrl) return null;
  return {
    baseUrl,
    responsesUrl: `${baseUrl}/responses`,
    modelsUrl: `${baseUrl}/models`,
    isPlainHttp: baseUrl.startsWith('http://'),
  };
}

/**
 * 校验远程 MCP Streamable HTTP 完整端点
 * 直接使用完整地址，不拼接模型服务路径
 */
export function normalizeMcpEndpoint(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\s#]/.test(trimmed)) return '';
  if (!/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) return '';
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

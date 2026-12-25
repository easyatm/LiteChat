// 格式化与校验工具函数

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function getDayBucket(timestamp) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const d = Number(timestamp) || 0;
  if (d >= startOfToday) return 0; // 今天
  if (d >= startOfToday - 86_400_000) return 1; // 昨天
  if (d >= startOfToday - 7 * 86_400_000) return 2; // 过去 7 天
  return 3; // 更早
}

export const dayLabels = ['今天', '昨天', '过去 7 天', '更早'];

export const toolStateLabels = {
  pending: '待确认',
  approved: '已同意',
  executing: '执行中',
  completed: '已完成',
  denied: '已拒绝',
  expired: '已过期',
  invalidated: '已失效',
  failed: '失败',
  unknown: '结果未知',
};

export const policyLabels = {
  manual: '手动确认',
  auto: '自动执行',
};

export const serviceKindLabels = {
  http: 'Streamable HTTP',
  stdio: '本机 stdio',
};

export const originLabels = {
  upload: '用户上传',
  output: '助手生成',
  tool: '工具产出',
};

export const reasoningEffortOptions = [
  { value: '', label: '默认（模型自带）', short: '默认' },
  { value: 'none', label: '关闭思考 (none)', short: '无' },
  { value: 'minimal', label: '极低 (minimal)', short: '极低' },
  { value: 'low', label: '低 (low)', short: '低' },
  { value: 'medium', label: '中 (medium)', short: '中' },
  { value: 'high', label: '高 (high)', short: '高' },
  { value: 'xhigh', label: '极高 (xhigh)', short: '极高' },
];

export const reasoningEffortLabels = Object.fromEntries(
  reasoningEffortOptions.map((o) => [o.value, o.short]),
);

export function formatTokenCount(val) {
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
    if (val >= 1000) {
      return `${(val / 1000).toFixed(2)}k`;
    }
    return val.toLocaleString();
  }
  return '—';
}

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)} s`;
  }
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${secs}s`;
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 兼容 HTTPS 与内网 HTTP 的可靠剪贴板复制
 * 优先使用 Clipboard API，失败或非安全上下文自动降级为 textarea + execCommand('copy')
 */
export async function copyToClipboard(text) {
  const value = String(text ?? '');
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 降级到 execCommand
    }
  }

  let textarea = null;
  try {
    const prevActive = document.activeElement;
    textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);

    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    if (prevActive && typeof prevActive.focus === 'function') {
      prevActive.focus({ preventScroll: true });
    }
    return ok;
  } catch {
    return false;
  } finally {
    textarea?.remove();
  }
}

/**
 * 与后端一致的上游地址预览与校验（绝不自动补 /v1）
 */
export function previewUpstreamUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[?#\s]/.test(trimmed)) return '';
  if (/^[a-z][\w+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return '';
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

export function previewMcpEndpoint(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\s#]/.test(trimmed) || !/^https?:\/\//i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname || parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

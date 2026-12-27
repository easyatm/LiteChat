import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
export const rootDir = path.resolve(serverDir, '..');

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseList(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function parseCliPort() {
  for (const arg of process.argv.slice(2)) {
    const match = arg.match(/^--port=(\d+)$/);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > 0 && n <= 65535) return n;
    }
  }
  return 0;
}

const dataDir = path.resolve(process.env.LITECHAT_DATA_DIR || path.join(rootDir, 'data'));

export const config = {
  // 监听地址与端口：默认监听 0.0.0.0:8420，可通过 --port 或 LITECHAT_PORT 覆盖
  host: process.env.LITECHAT_HOST || '0.0.0.0',
  port: parseCliPort() || parsePositiveInt(process.env.LITECHAT_PORT || process.env.PORT, 8420),

  // 数据区（非公开目录，严禁作为静态资源暴露）
  dataDir,
  dbPath: path.resolve(process.env.LITECHAT_DB_PATH || path.join(dataDir, 'litechat.sqlite')),
  upstreamLogsDbPath: path.resolve(
    process.env.LITECHAT_UPSTREAM_LOGS_DB_PATH || path.join(dataDir, 'upstream_logs.sqlite'),
  ),
  workspacesDir: path.join(dataDir, 'workspaces'),
  draftsDir: path.join(dataDir, 'drafts'),
  masterKeyPath: path.join(dataDir, '.master.key'),
  webDistDir: path.join(rootDir, 'web', 'dist'),

  // 允许的 Host 白名单（留空时仅校验格式与 Origin 同源，避免内网多 IP 访问误拦截）
  allowedHosts: parseList(process.env.LITECHAT_ALLOWED_HOSTS),
  // 额外的代理标记头名称（全部小写）
  extraProxyHeaders: parseList(process.env.LITECHAT_PROXY_HEADERS),
  // 允许直连免登录的额外 CIDR 网段（仅在明确配置时追加，默认只认 RFC1918 与 IPv6 ULA）
  extraPrivateCidrs: parseList(process.env.LITECHAT_TRUSTED_CIDRS),

  // 会话 Cookie 与安全参数
  sessionCookieName: 'litechat_session',
  csrfCookieName: 'litechat_csrf',
  sessionTtlMs: parsePositiveInt(process.env.LITECHAT_SESSION_TTL_MS, 7 * 24 * 60 * 60 * 1000),
  // 强制 Secure Cookie（设为 true 时无条件启用，默认仅在 HTTPS 请求下启用）
  forceSecureCookie: process.env.LITECHAT_SECURE_COOKIE === 'true',
  // 密码最小长度
  minPasswordLength: 8,
  // 最大并发密码校验数，防止分散撞库耗尽 CPU/内存
  maxConcurrentPasswordChecks: 4,

  // 附件与产物限制（按规划第 7.4 节）
  maxAttachmentsPerMessage: 6,
  maxImageBytes: 10 * 1024 * 1024,
  maxImagePixels: 25_000_000,
  maxTextFileBytes: 1 * 1024 * 1024,
  draftTtlMs: 24 * 60 * 60 * 1000,
  draftCleanupIntervalMs: 30 * 60 * 1000,

  // 请求体与并发限制
  maxJsonBytes: '2mb',
  maxTextInputChars: 100_000,
  maxWsMessageBytes: 256 * 1024,
  maxWsConnections: 100,

  // 对话、上游与工具执行限制
  upstreamTimeoutMs: parsePositiveInt(process.env.LITECHAT_UPSTREAM_TIMEOUT_MS, 300_000),
  modelsFetchTimeoutMs: 15_000,
  auxTimeoutMs: 20_000,
  mcpConnectTimeoutMs: 15_000,
  mcpToolTimeoutMs: 30_000,
  maxToolRounds: 8,
  maxToolResultBytes: 64 * 1024,
  confirmationTtlMs: 10 * 60 * 1000,

  // 上游 AI 访问明细保留条数（0 表示关闭记录）
  upstreamLogDefaultMaxCount: 200,
  upstreamLogMaxAllowedCount: 5000,
};

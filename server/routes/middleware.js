import { config } from '../config.js';
import { getDb, getSetting, writeAuditLog } from '../db.js';
import { evaluateAccess, isHostAllowed, isOriginAllowed } from '../security/access.js';
import { hashToken, safeEqualHex } from '../security/auth.js';
import { createSimpleRateLimiter, tokenLimiter } from '../security/rateLimit.js';

const generalLimiter = createSimpleRateLimiter({ windowMs: 60_000, max: 360 });

/**
 * 基础请求上下文：执行来源判定、Host 校验与通用速率保护
 */
export function attachAccessContext(req, res, next) {
  if (!isHostAllowed(req.headers)) {
    res.status(403).json({ error: '无效的 Host 请求头' });
    return;
  }
  const accessInfo = evaluateAccess(req);
  req.accessInfo = accessInfo;

  // 对 API 请求做基础限流（免登录路径同样受资源保护）
  if (req.path.startsWith('/api/')) {
    const rl = generalLimiter(accessInfo.clientIp);
    if (!rl.allowed) {
      res.set('Retry-After', String(rl.retryAfterSeconds));
      if (req.path === '/api/shortcut/chat') {
        res.status(429).type('text/plain; charset=utf-8').send('请求过于频繁，请稍后重试。');
      } else {
        res.status(429).json({ error: '请求过于频繁，请稍后重试' });
      }
      return;
    }
  }

  // 安全响应头
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('X-Frame-Options', 'DENY');
  next();
}

/**
 * 解析当前网页请求对应的已登录会话（免登录内网不颁发 Cookie 会话）
 */
export function resolveWebSession(req) {
  const rawToken = req.cookies?.[config.sessionCookieName];
  if (!rawToken || typeof rawToken !== 'string') return null;
  const tokenHash = hashToken(rawToken);
  const row = getDb()
    .prepare(
      `SELECT token_hash, csrf_token, expires_at FROM auth_sessions
       WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    )
    .get(tokenHash, Date.now());
  return row || null;
}

/**
 * 网页接口认证中间件（内网直连免登录，其余来源必须持有有效登录 Cookie）
 */
export function requireWebAuth(req, res, next) {
  res.set('Cache-Control', 'no-store, private');
  if (req.accessInfo?.trustedLan) {
    req.authContext = { trustedLan: true, mode: 'lan', session: null };
    next();
    return;
  }
  const session = resolveWebSession(req);
  if (!session) {
    res.status(401).json({ error: '请先登录个人空间' });
    return;
  }
  req.authContext = { trustedLan: false, mode: 'password', session };
  next();
}

/**
 * 网页写操作 CSRF 与 Origin 防护（免登录同样防止跨站请求伪造）
 */
export function requireSameOriginAndCsrf(req, res, next) {
  const method = req.method.toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    next();
    return;
  }
  if (!isOriginAllowed(req, req.accessInfo)) {
    writeAuditLog({
      eventType: 'csrf_blocked',
      entry: 'web',
      sourceIp: req.accessInfo?.clientIp || 'unknown',
      result: 'denied',
      detail: 'origin_mismatch',
    });
    res.status(403).json({ error: '跨站请求已被拒绝' });
    return;
  }

  // 登录接口在尚未有会话前只需校验 Origin 与自定义请求头
  const isLoginOrPublicPost = req.path === '/login' || req.originalUrl === '/api/auth/login';
  if (!req.authContext?.trustedLan && req.authContext?.session && !isLoginOrPublicPost) {
    const headerCsrf = String(req.headers['x-csrf-token'] || '');
    if (!headerCsrf || headerCsrf !== req.authContext.session.csrf_token) {
      res.status(403).json({ error: '安全校验失败，请刷新页面后重试' });
      return;
    }
  } else if (req.headers['x-litechat-request'] !== '1') {
    // 对内网免登录写操作也要求自定义头，防止普通 HTML 表单跨站提交
    res.status(403).json({ error: '缺少合法请求标识' });
    return;
  }
  next();
}

/**
 * 脚本对话接口独立认证中间件（响应始终为 UTF-8 纯文本）
 */
export function requireShortcutAuth(req, res, next) {
  res.set('Cache-Control', 'no-store, private');
  res.type('text/plain; charset=utf-8');

  // 拒绝浏览器跨站调用脚本接口
  if (req.headers.origin) {
    res.status(403).send('不允许从浏览器跨站调用脚本接口。');
    return;
  }

  if (req.accessInfo?.trustedLan) {
    req.shortcutAuth = { trustedLan: true };
    next();
    return;
  }

  const clientIp = req.accessInfo?.clientIp || 'unknown';
  const rl = tokenLimiter.check(clientIp);
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSeconds));
    writeAuditLog({
      eventType: 'shortcut_auth',
      entry: 'siri',
      sourceIp: clientIp,
      result: 'rate_limited',
      detail: rl.reason || '',
    });
    res.status(429).send('尝试过于频繁，请稍后重试。');
    return;
  }

  const authHeader = String(req.headers.authorization || '');
  const match = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    tokenLimiter.record(clientIp, false);
    writeAuditLog({
      eventType: 'shortcut_auth',
      entry: 'siri',
      sourceIp: clientIp,
      result: 'denied',
      detail: 'missing_bearer_token',
    });
    res.status(401).send('认证失败，请提供有效的脚本令牌。');
    return;
  }

  const storedHash = getSetting('script_token_hash', '');
  if (!storedHash) {
    tokenLimiter.record(clientIp, false);
    res.status(401).send('尚未创建脚本令牌，请在网页设置中创建。');
    return;
  }

  const incomingHash = hashToken(match[1]);
  if (!safeEqualHex(incomingHash, storedHash)) {
    tokenLimiter.record(clientIp, false);
    writeAuditLog({
      eventType: 'shortcut_auth',
      entry: 'siri',
      sourceIp: clientIp,
      result: 'denied',
      detail: 'invalid_token',
    });
    res.status(401).send('认证失败，请检查脚本令牌。');
    return;
  }

  tokenLimiter.record(clientIp, true);
  req.shortcutAuth = { trustedLan: false };
  next();
}

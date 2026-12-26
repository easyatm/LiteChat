import express from 'express';
import { config } from '../config.js';
import { deleteSetting, getDb, getSetting, setSetting, writeAuditLog } from '../db.js';
import {
  decryptSecret,
  encryptSecret,
  generateRandomToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../security/auth.js';
import { loginLimiter } from '../security/rateLimit.js';
import { isLocalExplorerAllowed } from '../security/access.js';
import { disconnectAuthSessions } from '../ws.js';
import { requireSameOriginAndCsrf, requireWebAuth, resolveWebSession } from './middleware.js';

const router = express.Router();

function setSessionCookie(res, rawToken, csrfToken, isHttps) {
  const secure = config.forceSecureCookie || Boolean(isHttps);
  const maxAge = config.sessionTtlMs;
  res.cookie(config.sessionCookieName, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge,
  });
  res.cookie(config.csrfCookieName, csrfToken, {
    httpOnly: false,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge,
  });
}

function clearSessionCookies(res, isHttps) {
  const secure = config.forceSecureCookie || Boolean(isHttps);
  res.clearCookie(config.sessionCookieName, { httpOnly: true, sameSite: 'lax', secure, path: '/' });
  res.clearCookie(config.csrfCookieName, { httpOnly: false, sameSite: 'lax', secure, path: '/' });
}

/**
 * 查询当前访问来源与认证状态（不泄露敏感信息）
 */
router.get('/status', (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const accessInfo = req.accessInfo;
  const passwordInitialized = Boolean(getSetting('access_password_hash', ''));
  const session = accessInfo.trustedLan ? null : resolveWebSession(req);
  const authenticated = accessInfo.trustedLan || Boolean(session);

  res.json({
    authenticated,
    trustedLan: accessInfo.trustedLan,
    accessMode: accessInfo.trustedLan ? '内网直连' : session ? '密码登录' : '未登录',
    remoteReason: accessInfo.reason,
    passwordInitialized,
    csrfToken: session?.csrf_token || '',
    tokenConfigured: Boolean(getSetting('script_token_hash', '')),
    isHttps: accessInfo.isHttps,
    canRevealInExplorer: isLocalExplorerAllowed(req),
  });
});

/**
 * 外部密码登录（严格防撞库限流 + 会话轮换）
 */
router.post('/login', requireSameOriginAndCsrf, async (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const accessInfo = req.accessInfo;
  const clientIp = accessInfo.clientIp;

  const storedHash = getSetting('access_password_hash', '');
  if (!storedHash) {
    res.status(403).json({
      error: '尚未设置访问密码，请在受信任的内网中完成首次设置',
    });
    return;
  }

  const rl = loginLimiter.check(clientIp);
  if (!rl.allowed) {
    res.set('Retry-After', String(rl.retryAfterSeconds));
    writeAuditLog({
      eventType: 'web_login',
      entry: 'web',
      sourceIp: clientIp,
      result: 'rate_limited',
      detail: rl.reason || '',
    });
    res.status(429).json({
      error: '验证尝试过于频繁，请稍后重试',
      retryAfterSeconds: rl.retryAfterSeconds,
    });
    return;
  }

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const check = await verifyPassword(password, storedHash);
  if (check.busy) {
    res.set('Retry-After', '2');
    res.status(429).json({ error: '服务器繁忙，请稍后重试', retryAfterSeconds: 2 });
    return;
  }

  if (!check.ok) {
    loginLimiter.record(clientIp, false);
    const nextCheck = loginLimiter.check(clientIp);
    writeAuditLog({
      eventType: 'web_login',
      entry: 'web',
      sourceIp: clientIp,
      result: 'failed',
      detail: 'invalid_password',
    });
    if (!nextCheck.allowed) {
      res.set('Retry-After', String(nextCheck.retryAfterSeconds));
      res.status(429).json({
        error: '验证失败，请稍后重试',
        retryAfterSeconds: nextCheck.retryAfterSeconds,
      });
      return;
    }
    res.status(401).json({ error: '验证失败，请检查密码后重试' });
    return;
  }

  // 登录成功：重置失败计数并轮换服务端会话 ID
  loginLimiter.record(clientIp, true);
  const oldSession = resolveWebSession(req);
  const db = getDb();
  if (oldSession) {
    db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ?').run(
      Date.now(),
      oldSession.token_hash,
    );
    disconnectAuthSessions(oldSession.token_hash);
  }

  const rawToken = generateRandomToken('lc_', 32);
  const tokenHash = hashToken(rawToken);
  const csrfToken = generateRandomToken('cs_', 18);
  const now = Date.now();
  db.prepare(
    `INSERT INTO auth_sessions(token_hash, csrf_token, source_ip, is_https, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(tokenHash, csrfToken, clientIp, accessInfo.isHttps ? 1 : 0, now, now + config.sessionTtlMs);

  setSessionCookie(res, rawToken, csrfToken, accessInfo.isHttps);
  writeAuditLog({
    eventType: 'web_login',
    entry: 'web',
    sourceIp: clientIp,
    result: 'success',
  });

  res.json({
    ok: true,
    authenticated: true,
    accessMode: '密码登录',
    csrfToken,
  });
});

/**
 * 退出登录：撤销当前会话并关闭关联 WebSocket 连接
 */
router.post('/logout', requireSameOriginAndCsrf, (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const session = resolveWebSession(req);
  if (session) {
    getDb()
      .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ?')
      .run(Date.now(), session.token_hash);
    disconnectAuthSessions(session.token_hash);
    writeAuditLog({
      eventType: 'web_logout',
      entry: 'web',
      sourceIp: req.accessInfo.clientIp,
      result: 'success',
    });
  }
  clearSessionCookies(res, req.accessInfo.isHttps);
  res.json({ ok: true });
});

/**
 * 读取当前访问密码（受网页认证保护且禁止缓存，供配置页回显；旧版仅存哈希时返回空串）
 */
router.get('/password', requireWebAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const configured = Boolean(getSetting('access_password_hash', ''));
  const enc = getSetting('access_password_enc', '');
  const password = configured && enc ? decryptSecret(enc) : '';
  res.json({ configured, password });
});

/**
 * 首次设置或修改访问密码
 * 未设置密码时只允许受信任内网直连完成初始化
 */
router.put('/password', requireWebAuth, requireSameOriginAndCsrf, async (req, res) => {
  const existingHash = getSetting('access_password_hash', '');
  if (!existingHash && !req.authContext.trustedLan) {
    res.status(403).json({ error: '仅允许受信任的内网直连完成首次密码设置' });
    return;
  }

  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (newPassword.length < config.minPasswordLength) {
    res.status(400).json({ error: `密码至少需要 ${config.minPasswordLength} 个字符` });
    return;
  }

  // 如果已存在密码且通过外部密码登录修改，要求校验当前密码
  if (existingHash && !req.authContext.trustedLan) {
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const check = await verifyPassword(currentPassword, existingHash);
    if (!check.ok) {
      res.status(401).json({ error: '当前密码验证失败' });
      return;
    }
  }

  const hashed = await hashPassword(newPassword);
  setSetting('access_password_hash', hashed);
  setSetting('access_password_enc', encryptSecret(newPassword));

  // 改密后撤销所有现有外部登录会话和关联 WS 连接
  getDb().prepare('UPDATE auth_sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(Date.now());
  disconnectAuthSessions(null);
  clearSessionCookies(res, req.accessInfo.isHttps);
  loginLimiter.reset();

  writeAuditLog({
    eventType: existingHash ? 'password_changed' : 'password_initialized',
    entry: 'web',
    sourceIp: req.accessInfo.clientIp,
    result: 'success',
  });

  res.json({ ok: true, requireRelogin: !req.authContext.trustedLan });
});

/**
 * 读取当前脚本 Token（受网页认证保护且禁止缓存，直接在配置页展示）
 */
router.get('/token', requireWebAuth, (_req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const configured = Boolean(getSetting('script_token_hash', ''));
  const enc = getSetting('script_token_enc', '');
  const token = configured && enc ? decryptSecret(enc) : '';
  const createdAt = Number(getSetting('script_token_created_at', '0')) || null;
  res.json({ configured, token, createdAt });
});

/**
 * 创建或轮换脚本 Token（保存摘要用于鉴权，同时加密保存供配置页直接查看与复制）
 */
router.post('/token', requireWebAuth, requireSameOriginAndCsrf, (req, res) => {
  const rawToken = generateRandomToken('lcs_', 24);
  const hash = hashToken(rawToken);
  const enc = encryptSecret(rawToken);
  const now = String(Date.now());
  setSetting('script_token_hash', hash);
  setSetting('script_token_enc', enc);
  setSetting('script_token_created_at', now);

  writeAuditLog({
    eventType: 'script_token_issued',
    entry: 'web',
    sourceIp: req.accessInfo.clientIp,
    result: 'success',
  });

  res.json({ ok: true, token: rawToken, createdAt: Number(now) });
});

/**
 * 撤销脚本 Token
 */
router.delete('/token', requireWebAuth, requireSameOriginAndCsrf, (req, res) => {
  deleteSetting('script_token_hash');
  deleteSetting('script_token_enc');
  deleteSetting('script_token_created_at');

  writeAuditLog({
    eventType: 'script_token_revoked',
    entry: 'web',
    sourceIp: req.accessInfo.clientIp,
    result: 'success',
  });

  res.json({ ok: true });
});

/**
 * 获取近期访问与认证审计日志（不含凭据和对话正文）
 */
router.get('/audit', requireWebAuth, (_req, res) => {
  const rows = getDb()
    .prepare('SELECT id, event_type, entry, source_ip, result, detail, created_at FROM audit_logs ORDER BY id DESC LIMIT 30')
    .all();
  res.json({
    tokenConfigured: Boolean(getSetting('script_token_hash', '')),
    tokenCreatedAt: Number(getSetting('script_token_created_at', '0')) || null,
    passwordInitialized: Boolean(getSetting('access_password_hash', '')),
    logs: rows.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      entry: r.entry,
      sourceIp: r.source_ip,
      result: r.result,
      detail: r.detail,
      createdAt: r.created_at,
    })),
  });
});

export default router;

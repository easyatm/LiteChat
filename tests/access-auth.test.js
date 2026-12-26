import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { evaluateAccess, isLocalExplorerAllowed, isOriginAllowed } from '../server/security/access.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  hashToken,
  safeEqualHex,
  verifyPassword,
} from '../server/security/auth.js';
import { loginLimiter, tokenLimiter } from '../server/security/rateLimit.js';

test('来源判定：未知地址、带代理头及非内网地址均需认证', () => {
  // 未知或空地址
  assert.equal(evaluateAccess({ socket: {}, headers: {} }).trustedLan, false);
  // 回环带代理头（模拟同机 Nginx）必须认证
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-litechat-proxy': '1' } }).trustedLan,
    false,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '::1' }, headers: { 'x-real-ip': '203.0.113.10' } }).trustedLan,
    false,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '192.168.1.5' } }).trustedLan,
    false,
  );
  // 内网带空代理标记头（忽略大小写）
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '192.168.1.25' }, headers: { 'x-real-ip': '' } }).trustedLan,
    false,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '192.168.1.25' }, headers: { 'X-Forwarded-For': '' } }).trustedLan,
    false,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '10.0.0.8' }, headers: { forwarded: 'for=10.0.0.8' } }).trustedLan,
    false,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '10.0.0.8' }, headers: { via: '1.1 nginx' } }).trustedLan,
    false,
  );
  // 公网直连伪造内网转发地址
  assert.equal(
    evaluateAccess({
      socket: { remoteAddress: '203.0.113.10' },
      headers: { 'x-forwarded-for': '192.168.1.5' },
    }).trustedLan,
    false,
  );
  // link-local 不视为可信内网
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '169.254.10.1' }, headers: {} }).trustedLan,
    false,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: 'fe80::1' }, headers: {} }).trustedLan,
    false,
  );
});

test('来源判定：本机回环、RFC1918 与 IPv6 ULA 无代理头允许直连，Host/Connection/Upgrade 不触发代理判定', () => {
  const wsHeaders = { host: '192.168.1.10:3000', connection: 'Upgrade', upgrade: 'websocket' };
  // 本机回环直连免登录
  assert.equal(evaluateAccess({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }).trustedLan, true);
  assert.equal(evaluateAccess({ socket: { remoteAddress: '::1' }, headers: {} }).trustedLan, true);
  assert.equal(evaluateAccess({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }).trustedLan, true);
  // 私有内网直连免登录
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '192.168.1.50' }, headers: wsHeaders }).trustedLan,
    true,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '::ffff:192.168.1.50' }, headers: wsHeaders }).trustedLan,
    true,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '10.20.30.40' }, headers: {} }).trustedLan,
    true,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: '172.16.5.6' }, headers: {} }).trustedLan,
    true,
  );
  assert.equal(
    evaluateAccess({ socket: { remoteAddress: 'fd12:3456:789a::1' }, headers: {} }).trustedLan,
    true,
  );
});

test('回环代理链路：可从 X-Real-IP 读取限流审计 IP，但绝不赋予免登录', () => {
  const info = evaluateAccess({
    socket: { remoteAddress: '127.0.0.1', encrypted: false },
    headers: { 'x-real-ip': '203.0.113.88', 'x-forwarded-proto': 'https', host: 'chat.example.com' },
  });
  assert.equal(info.trustedLan, false);
  assert.equal(info.isProxyLoopback, true);
  assert.equal(info.clientIp, '203.0.113.88');
  assert.equal(info.isHttps, true);

  assert.equal(
    isOriginAllowed({ headers: { origin: 'https://chat.example.com', host: 'chat.example.com' } }, info),
    true,
  );
  assert.equal(
    isOriginAllowed({ headers: { origin: 'https://evil.example.com', host: 'chat.example.com' } }, info),
    false,
  );
});

test('密码慢哈希、Token 摘要与 AES-256-GCM 密钥加解密', async () => {
  const hashed = await hashPassword('StrongPass!2026');
  assert.equal((await verifyPassword('StrongPass!2026', hashed)).ok, true);
  assert.equal((await verifyPassword('WrongPass!2026', hashed)).ok, false);

  const tokHash = hashToken('lcs_test_token_123');
  assert.equal(safeEqualHex(tokHash, hashToken('lcs_test_token_123')), true);
  assert.equal(safeEqualHex(tokHash, hashToken('lcs_other_token')), false);

  const encrypted = encryptSecret('sk-secret-value-999');
  assert.ok(!encrypted.includes('sk-secret-value-999'));
  assert.equal(decryptSecret(encrypted), 'sk-secret-value-999');
});

test('登录与脚本 Token 限流相互独立', () => {
  loginLimiter.reset();
  tokenLimiter.reset();
  loginLimiter.record('1.1.1.1', false);
  loginLimiter.record('2.2.2.2', false);
  loginLimiter.record('3.3.3.3', false);
  assert.equal(loginLimiter.check('4.4.4.4').allowed, false);
  assert.equal(tokenLimiter.check('4.4.4.4').allowed, true);
  loginLimiter.reset();
  tokenLimiter.reset();
});

test('资源管理器本机判定：仅 win32 且无代理头的本机环回/网卡 IP 允许，远程或代理拒绝', () => {
  const isWin = process.platform === 'win32';
  // 环回地址无代理头
  assert.equal(isLocalExplorerAllowed({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), isWin);
  assert.equal(isLocalExplorerAllowed({ socket: { remoteAddress: '::1' }, headers: {} }), isWin);
  assert.equal(isLocalExplorerAllowed({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }), isWin);
  // 本机任意网卡 IPv4 地址
  const localIpv4 = Object.values(os.networkInterfaces())
    .flat()
    .find((info) => info && info.family === 'IPv4' && !info.internal)?.address;
  if (localIpv4) {
    assert.equal(isLocalExplorerAllowed({ socket: { remoteAddress: localIpv4 }, headers: {} }), isWin);
  }
  // 存在代理头（即使声称回环）必须拒绝
  assert.equal(
    isLocalExplorerAllowed({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '127.0.0.1' } }),
    false,
  );
  // 其他远程 IP 必须拒绝
  assert.equal(isLocalExplorerAllowed({ socket: { remoteAddress: '203.0.113.99' }, headers: {} }), false);
});

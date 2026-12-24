import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

// 密码哈希、会话令牌摘要与上游密钥可恢复加密（AES-256-GCM）

const scryptParams = {
  N: 16384,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
};
const keyLen = 64;

let activePasswordChecks = 0;

/**
 * 使用带随机盐的 scrypt 慢哈希加密访问密码
 * 存储格式：scrypt$N$r$p$saltHex$hashHex
 */
export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < config.minPasswordLength) {
    throw new Error(`密码至少需要 ${config.minPasswordLength} 个字符`);
  }
  const salt = crypto.randomBytes(16);
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLen, scryptParams, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });
  return `scrypt$${scryptParams.N}$${scryptParams.r}$${scryptParams.p}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * 校验访问密码（带并发上限保护，防止分散撞库耗尽资源）
 * 返回：{ ok: boolean, busy?: boolean }
 */
export async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string' || !storedHash) {
    return { ok: false };
  }
  if (activePasswordChecks >= config.maxConcurrentPasswordChecks) {
    return { ok: false, busy: true };
  }
  activePasswordChecks += 1;
  try {
    const parts = storedHash.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') {
      return { ok: false };
    }
    const N = Number.parseInt(parts[1], 10);
    const r = Number.parseInt(parts[2], 10);
    const p = Number.parseInt(parts[3], 10);
    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    if (!salt.length || !expected.length) return { ok: false };

    const derived = await new Promise((resolve, reject) => {
      crypto.scrypt(
        password,
        salt,
        expected.length,
        { N, r, p, maxmem: 64 * 1024 * 1024 },
        (err, buf) => {
          if (err) reject(err);
          else resolve(buf);
        },
      );
    });
    if (derived.length !== expected.length) return { ok: false };
    return { ok: crypto.timingSafeEqual(derived, expected) };
  } catch {
    return { ok: false };
  } finally {
    activePasswordChecks -= 1;
  }
}

/**
 * 计算会话或脚本 Token 的 SHA-256 摘要（十六进制）
 */
export function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

/**
 * 安全比较两个等长摘要字符串
 */
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/**
 * 生成随机令牌（会话 ID / CSRF Token / 脚本 Token）
 */
export function generateRandomToken(prefix = '', bytes = 32) {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
}

let cachedMasterKey = null;

/**
 * 加载或生成用于加密上游密钥的主密钥（32 字节）
 * 优先使用环境变量 LITECHAT_MASTER_KEY；否则在数据目录创建受限权限密钥文件
 */
export function getMasterKey() {
  if (cachedMasterKey) return cachedMasterKey;

  const envKey = process.env.LITECHAT_MASTER_KEY;
  if (envKey) {
    const trimmed = envKey.trim();
    const asHex = /^[0-9a-fA-F]{64}$/.test(trimmed);
    cachedMasterKey = asHex
      ? Buffer.from(trimmed, 'hex')
      : crypto.createHash('sha256').update(trimmed).digest();
    return cachedMasterKey;
  }

  fs.mkdirSync(path.dirname(config.masterKeyPath), { recursive: true });
  if (fs.existsSync(config.masterKeyPath)) {
    const hex = fs.readFileSync(config.masterKeyPath, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(hex)) {
      cachedMasterKey = Buffer.from(hex, 'hex');
      return cachedMasterKey;
    }
  }
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(config.masterKeyPath, generated.toString('hex'), { mode: 0o600 });
  cachedMasterKey = generated;
  return cachedMasterKey;
}

/**
 * 重置缓存主密钥（仅供测试切换目录使用）
 */
export function resetMasterKeyCache() {
  cachedMasterKey = null;
}

/**
 * 使用 AES-256-GCM 加密敏感配置（如上游 API 密钥、MCP 凭据、环境变量）
 */
export function encryptSecret(plainText) {
  if (plainText === undefined || plainText === null || plainText === '') return '';
  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/**
 * 解密 AES-256-GCM 密文
 */
export function decryptSecret(cipherText) {
  if (!cipherText || typeof cipherText !== 'string') return '';
  const parts = cipherText.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return '';
  try {
    const key = getMasterKey();
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const data = Buffer.from(parts[3], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * 生成仅用于界面展示的掩码（绝不暴露完整密钥）
 */
export function maskSecret(hasValue) {
  return hasValue ? '••••••••' : '';
}

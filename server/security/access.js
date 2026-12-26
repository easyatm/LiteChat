import net from 'node:net';
import os from 'node:os';
import { config } from '../config.js';

// 内网直连与反向代理来源判定模块（HTTP 与 WebSocket 握手共用）

// 需要视为代理证据的请求头（忽略大小写，按是否存在判断）
const exactProxyHeaders = new Set([
  'forwarded',
  'x-real-ip',
  'via',
  'x-litechat-proxy',
  'x-proxy-by',
  'x-nginx-proxy',
  'cf-connecting-ip',
  'true-client-ip',
  ...config.extraProxyHeaders,
]);

/**
 * 判断请求中是否存在代理标记头
 * 注意：Host、Connection、Upgrade 本身不是代理证据
 */
export function hasProxyHeaders(headers) {
  if (!headers || typeof headers !== 'object') return false;
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-forwarded-') || exactProxyHeaders.has(lower)) {
      return true;
    }
  }
  return false;
}

/**
 * 将 IPv4 字符串转为 32 位无符号整数，失败返回 null
 */
function parseIpv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    // 禁止前导零（如 010），避免解析歧义
    if (part.length > 1 && part.startsWith('0')) return null;
    result = ((result << 8) | n) >>> 0;
  }
  return result;
}

/**
 * 展开 IPv6 地址为 8 个 16 位组，失败返回 null
 */
function expandIpv6(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  // 处理尾部嵌合的 IPv4（例如 ::ffff:192.168.1.10）
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.includes('.')) {
    const v4Part = addr.slice(lastColon + 1);
    const v4Int = parseIpv4ToInt(v4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (str) => (str ? str.split(':').map((g) => Number.parseInt(g, 16)) : []);
  let groups;
  if (halves.length === 2) {
    const left = parseGroups(halves[0]);
    const right = parseGroups(halves[1]);
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    groups = parseGroups(addr);
  }
  if (groups.length !== 8) return null;
  for (const g of groups) {
    if (!Number.isInteger(g) || g < 0 || g > 0xffff) return null;
  }
  return groups;
}

/**
 * 规范化 TCP 对端地址
 * 返回 { raw, ip, family: 4 | 6 } 或 null（未知/解析失败）
 */
export function normalizeRemoteAddress(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let trimmed = raw.trim();
  if (!trimmed) return null;

  // 去掉 IPv6 作用域后缀
  const zoneIdx = trimmed.indexOf('%');
  if (zoneIdx !== -1) trimmed = trimmed.slice(0, zoneIdx);

  const family = net.isIP(trimmed);
  if (family === 4) {
    return { raw, ip: trimmed, family: 4, v4Int: parseIpv4ToInt(trimmed) };
  }
  if (family === 6) {
    const groups = expandIpv6(trimmed);
    if (!groups) return null;
    // IPv4 映射地址 ::ffff:a.b.c.d 规范化为 IPv4 处理
    const isV4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff;
    if (isV4Mapped) {
      const v4Int = ((groups[6] << 16) | groups[7]) >>> 0;
      const ip = [
        (v4Int >>> 24) & 0xff,
        (v4Int >>> 16) & 0xff,
        (v4Int >>> 8) & 0xff,
        v4Int & 0xff,
      ].join('.');
      return { raw, ip, family: 4, v4Int };
    }
    return { raw, ip: trimmed.toLowerCase(), family: 6, groups };
  }
  return null;
}

function matchIpv4Cidr(v4Int, baseIp, prefix) {
  const baseInt = parseIpv4ToInt(baseIp);
  if (baseInt === null || v4Int === null) return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (v4Int & mask) === (baseInt & mask);
}

function matchExtraPrivateCidrs(addr) {
  for (const cidr of config.extraPrivateCidrs) {
    const [base, prefixStr] = cidr.split('/');
    const prefix = Number.parseInt(prefixStr, 10);
    if (!base || !Number.isInteger(prefix)) continue;
    if (addr.family === 4 && net.isIPv4(base) && prefix >= 0 && prefix <= 32) {
      if (matchIpv4Cidr(addr.v4Int, base, prefix)) return true;
    }
  }
  return false;
}

/**
 * 判断规范化地址是否为回环地址（127.0.0.0/8 或 ::1）
 */
export function isLoopbackAddress(addr) {
  if (!addr) return false;
  if (addr.family === 4) {
    return matchIpv4Cidr(addr.v4Int, '127.0.0.0', 8);
  }
  if (addr.family === 6) {
    return addr.groups.slice(0, 7).every((g) => g === 0) && addr.groups[7] === 1;
  }
  return false;
}

/**
 * 判断规范化地址是否为本机 IP（环回地址或本机任意网卡 IP）
 */
export function isLocalMachineAddress(addr) {
  if (!addr) return false;
  if (isLoopbackAddress(addr)) return true;
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const iface of list) {
      const localAddr = normalizeRemoteAddress(iface.address);
      if (!localAddr || localAddr.family !== addr.family) continue;
      if (addr.family === 4 && localAddr.v4Int === addr.v4Int) return true;
      if (addr.family === 6 && localAddr.groups.every((g, i) => g === addr.groups[i])) return true;
    }
  }
  return false;
}

/**
 * 判断当前请求是否允许调用本机 Windows 资源管理器
 * 严格要求：win32 系统、无代理头、真实 TCP 对端为本机环回或本机网卡 IP
 */
export function isLocalExplorerAllowed(req) {
  if (process.platform !== 'win32') return false;
  const access = req?.accessInfo || evaluateAccess(req);
  if (access.proxyHeaderPresent) return false;
  const addr = normalizeRemoteAddress(req?.socket?.remoteAddress);
  return isLocalMachineAddress(addr);
}

/**
 * 判断规范化地址是否属于允许的私有内网网段
 * 严格匹配 IPv4 RFC 1918 与 IPv6 ULA (fc00::/7)，不包含 link-local/多播/保留地址
 */
export function isPrivateLanAddress(addr) {
  if (!addr) return false;
  if (addr.family === 4) {
    if (matchIpv4Cidr(addr.v4Int, '10.0.0.0', 8)) return true;
    if (matchIpv4Cidr(addr.v4Int, '172.16.0.0', 12)) return true;
    if (matchIpv4Cidr(addr.v4Int, '192.168.0.0', 16)) return true;
    return matchExtraPrivateCidrs(addr);
  }
  if (addr.family === 6) {
    // IPv6 ULA: fc00::/7 (首组 0xfc00 ~ 0xfdff)
    return (addr.groups[0] & 0xfe00) === 0xfc00;
  }
  return false;
}

/**
 * 统一来源判定函数（命中即停止）
 * 判定顺序：
 * 1. 对端未知/解析失败 → 必须认证
 * 2. 存在代理标记头（忽略大小写，不论值是否为空） → 必须认证
 * 3. 对端为本机回环（127.0.0.0/8、::1）或私有内网网段（RFC 1918、IPv6 ULA、额外配置的 CIDR） → 全权限免登录 / 免 Token
 * 4. 其他来源（包括公网直连等） → 必须认证
 *
 * 返回：
 * - trustedLan: boolean（是否允许直连免登录/免 Token）
 * - reason: 'unknown' | 'proxy_header' | 'loopback_local' | 'private_lan' | 'external'
 * - remoteIp: 真实 TCP 对端规范化 IP
 * - clientIp: 仅用于限流和审计的客户端 IP（绝不参与免登录判断）
 * - isProxyLoopback: 是否为可信同机回环代理链路
 * - isHttps: 是否为 HTTPS 连接
 */
export function evaluateAccess(reqOrLike) {
  const remoteRaw = reqOrLike?.socket?.remoteAddress;
  const headers = reqOrLike?.headers || {};
  const addr = normalizeRemoteAddress(remoteRaw);
  const proxyPresent = hasProxyHeaders(headers);

  // 计算仅用于限流/审计的 clientIp
  const isLoopback = isLoopbackAddress(addr);
  const isProxyLoopback = isLoopback && proxyPresent;
  let clientIp = addr?.ip || 'unknown';
  if (isProxyLoopback) {
    const xRealIp = typeof headers['x-real-ip'] === 'string' ? headers['x-real-ip'].trim() : '';
    const xff = typeof headers['x-forwarded-for'] === 'string' ? headers['x-forwarded-for'].trim() : '';
    const candidate = xRealIp || (xff ? xff.split(',')[0].trim() : '');
    const parsedCandidate = normalizeRemoteAddress(candidate);
    if (parsedCandidate) {
      clientIp = parsedCandidate.ip;
    }
  }

  // 判断是否为 HTTPS（供 Cookie Secure 标志使用）
  const protoHeader =
    isProxyLoopback && typeof headers['x-forwarded-proto'] === 'string'
      ? headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
      : '';
  const isHttps = Boolean(reqOrLike?.socket?.encrypted) || protoHeader === 'https';

  const base = {
    remoteIp: addr?.ip || 'unknown',
    clientIp,
    proxyHeaderPresent: proxyPresent,
    isProxyLoopback,
    isHttps,
  };

  // 1. 对端未知、解析失败 → 必须认证
  if (!addr) {
    return { ...base, trustedLan: false, reason: 'unknown' };
  }

  // 2. 存在代理标记头 → 必须认证（不论值是否为空、不论声称客户端 IP）
  if (proxyPresent) {
    return { ...base, trustedLan: false, reason: 'proxy_header' };
  }

  // 3. 本机回环或私有内网网段且无代理头 → 全权限免登录 / 免 Token
  if (isLoopback) {
    return { ...base, trustedLan: true, reason: 'loopback_local' };
  }
  if (isPrivateLanAddress(addr)) {
    return { ...base, trustedLan: true, reason: 'private_lan' };
  }

  // 4. 其他来源（包括公网直连等） → 必须认证
  return { ...base, trustedLan: false, reason: 'external' };
}

/**
 * 校验 Host 头是否合法（可选白名单）
 */
export function isHostAllowed(headers) {
  const rawHost = headers?.host;
  if (!rawHost || typeof rawHost !== 'string') return false;
  const host = rawHost.trim().toLowerCase();
  if (!host || /[\s/\\@]/.test(host)) return false;
  if (config.allowedHosts.length === 0) return true;
  const hostname = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1)
    : host.split(':')[0];
  return config.allowedHosts.includes(host) || config.allowedHosts.includes(hostname);
}

/**
 * 校验浏览器 Origin 是否与当前请求同源（用于写操作和 WebSocket 升级防跨站）
 */
export function isOriginAllowed(req, accessInfo) {
  const origin = req.headers?.origin;
  // 非浏览器请求（例如无 Origin 头）放行给后续认证和自定义头校验
  if (!origin) return true;
  if (origin === 'null') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return false;

  const reqHost = (
    (accessInfo?.isProxyLoopback && req.headers['x-forwarded-host']) ||
    req.headers.host ||
    ''
  )
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!reqHost) return false;

  return parsed.host.toLowerCase() === reqHost;
}

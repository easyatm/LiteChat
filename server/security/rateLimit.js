// 登录与脚本 Token 分开限流：按来源 IP 速率限制 + 单账号全局连续失败递增冷却

class EntryRateLimiter {
  constructor({
    ipWindowMs = 60_000,
    ipMaxAttempts = 20,
    globalFailureThreshold = 3,
    baseCooldownMs = 5_000,
    maxCooldownMs = 60_000,
  } = {}) {
    this.ipWindowMs = ipWindowMs;
    this.ipMaxAttempts = ipMaxAttempts;
    this.globalFailureThreshold = globalFailureThreshold;
    this.baseCooldownMs = baseCooldownMs;
    this.maxCooldownMs = maxCooldownMs;

    this.ipAttempts = new Map(); // ip -> { count, resetAt }
    this.globalFailures = 0;
    this.globalBlockedUntil = 0;
  }

  /**
   * 检查当前请求是否允许继续校验
   */
  check(ip) {
    const now = Date.now();
    // 清理过期条目，避免内存无限增长
    if (this.ipAttempts.size > 2000) {
      for (const [k, v] of this.ipAttempts) {
        if (v.resetAt <= now) this.ipAttempts.delete(k);
      }
    }

    if (this.globalBlockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((this.globalBlockedUntil - now) / 1000)),
        reason: 'global_cooldown',
      };
    }

    const key = String(ip || 'unknown');
    const bucket = this.ipAttempts.get(key);
    if (bucket && bucket.resetAt > now) {
      if (bucket.count >= this.ipMaxAttempts) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
          reason: 'ip_rate_limit',
        };
      }
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * 记录一次尝试结果
   */
  record(ip, success) {
    const now = Date.now();
    const key = String(ip || 'unknown');
    let bucket = this.ipAttempts.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + this.ipWindowMs };
      this.ipAttempts.set(key, bucket);
    }
    bucket.count += 1;

    if (success) {
      this.globalFailures = 0;
      this.globalBlockedUntil = 0;
      return;
    }

    this.globalFailures += 1;
    if (this.globalFailures >= this.globalFailureThreshold) {
      const steps = Math.floor((this.globalFailures - this.globalFailureThreshold) / 2);
      const cooldown = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** steps);
      this.globalBlockedUntil = now + cooldown;
    }
  }

  reset() {
    this.ipAttempts.clear();
    this.globalFailures = 0;
    this.globalBlockedUntil = 0;
  }
}

export const loginLimiter = new EntryRateLimiter({
  ipWindowMs: 60_000,
  ipMaxAttempts: 15,
  globalFailureThreshold: 3,
  baseCooldownMs: 5_000,
  maxCooldownMs: 60_000,
});

export const tokenLimiter = new EntryRateLimiter({
  ipWindowMs: 60_000,
  ipMaxAttempts: 30,
  globalFailureThreshold: 5,
  baseCooldownMs: 3_000,
  maxCooldownMs: 30_000,
});

// 轻量通用请求限流（用于避免免登录路径被高频滥用）
export function createSimpleRateLimiter({ windowMs = 60_000, max = 300 } = {}) {
  const buckets = new Map();
  return function checkSimple(ip) {
    const now = Date.now();
    if (buckets.size > 4000) {
      for (const [k, v] of buckets) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }
    const key = String(ip || 'unknown');
    let b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > max) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  };
}

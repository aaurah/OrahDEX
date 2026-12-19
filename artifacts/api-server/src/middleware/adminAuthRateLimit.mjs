const AUTH_MAX_FAILURES = 5;
const AUTH_WINDOW_MS = 60_000;
const AUTH_COOLDOWN_MS = 15 * 60_000;
const MAX_AUTH_BUCKETS = 10_000;

/**
 * Admin login failures are isolated by the trusted client IP. A failed
 * attempt from one network must not lock every administrator out globally.
 */
export class AdminAuthRateLimiter {
  constructor(options = {}) {
    this.maxFailures = options.maxFailures ?? AUTH_MAX_FAILURES;
    this.windowMs = options.windowMs ?? AUTH_WINDOW_MS;
    this.cooldownMs = options.cooldownMs ?? AUTH_COOLDOWN_MS;
    this.maxBuckets = options.maxBuckets ?? MAX_AUTH_BUCKETS;
    this.buckets = new Map();
  }

  prune(now = Date.now()) {
    for (const [ip, bucket] of this.buckets) {
      if (bucket.blockedUntil <= now && bucket.windowStart + this.windowMs <= now) {
        this.buckets.delete(ip);
      }
    }
  }

  check(ip, now = Date.now()) {
    this.prune(now);
    const bucket = this.buckets.get(ip);
    if (bucket?.blockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000)),
      };
    }
    if (!bucket && this.buckets.size >= this.maxBuckets) {
      return { allowed: false, retryAfterSeconds: 60 };
    }
    if (bucket && now - bucket.windowStart > this.windowMs) {
      this.buckets.set(ip, { count: 0, windowStart: now, blockedUntil: 0 });
    }
    return { allowed: true };
  }

  recordFailure(ip, now = Date.now()) {
    this.prune(now);
    let bucket = this.buckets.get(ip);
    if (bucket?.blockedUntil > now) return;
    if (!bucket || now - bucket.windowStart > this.windowMs) {
      if (!bucket && this.buckets.size >= this.maxBuckets) return;
      bucket = { count: 0, windowStart: now, blockedUntil: 0 };
    }
    bucket.count += 1;
    if (bucket.count >= this.maxFailures) bucket.blockedUntil = now + this.cooldownMs;
    this.buckets.set(ip, bucket);
  }
}

export const adminAuthRateLimiter = new AdminAuthRateLimiter();

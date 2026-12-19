export interface AdminAuthRateLimitOptions {
  maxFailures?: number;
  windowMs?: number;
  cooldownMs?: number;
  maxBuckets?: number;
}

export interface AdminAuthRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
}

export class AdminAuthRateLimiter {
  constructor(options?: AdminAuthRateLimitOptions);
  prune(now?: number): void;
  check(ip: string, now?: number): AdminAuthRateLimitDecision;
  recordFailure(ip: string, now?: number): void;
}

export const adminAuthRateLimiter: AdminAuthRateLimiter;

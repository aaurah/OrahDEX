export function readPresentedApiKey(apiKeyHeader, authorization) {
  const headerValue = apiKeyHeader?.trim() ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? "")?.[1]?.trim() ?? "";
  const bearerLooksLikeKey = /^orah_/i.test(bearer);
  const bearerKey = bearer.startsWith("orah_") ? bearer : "";
  if (bearerLooksLikeKey && !bearerKey) return { kind: "invalid" };
  if (headerValue) {
    if (!headerValue.startsWith("orah_")) return { kind: "invalid" };
    if (bearerKey && bearerKey !== headerValue) return { kind: "invalid" };
    return { kind: "key", value: headerValue };
  }
  if (bearerKey) return { kind: "key", value: bearerKey };
  return { kind: "none" };
}

export function canStoredApiKeyAccess(type, method) {
  return type === "private" || ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

export function nextMinuteWindow(currentStart, currentCount, limit, now) {
  const windowStart = Math.floor(now / 60_000) * 60_000;
  const count = currentStart === windowStart && Number.isSafeInteger(currentCount) && currentCount >= 0
    ? currentCount
    : 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || count >= limit) {
    return {
      allowed: false,
      windowStart,
      count,
      retryAfterSeconds: Math.max(1, Math.ceil((windowStart + 60_000 - now) / 1000)),
    };
  }
  return { allowed: true, windowStart, count: count + 1, retryAfterSeconds: 0 };
}
